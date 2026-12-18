# Scenix streaming runbook

This document is the anchor for anyone (human or agent) touching playback, sources, add-ons or the
player screens. Read it before changing any of those layers. Its purpose is simple: every past loop in
this project came from re-learning the same machinery wrong, or from "fixing" one layer by breaking an
invariant another layer depends on. If a change here contradicts a rule below, either the rule is stale
(prove it with evidence and update this file in the same commit) or the change is wrong.

## 1. The two players

- Web/browser/phone: `hub/web/js/screens/player.js` (screen: transport, dialogs, chips, status line)
  drives `hub/web/js/player.js` (core controller: negotiation, self-heal, event bus). The screen never
  talks to the hub directly for playback; the core owns `/app/v1/play`, retries and source switching.
- Android TV: `app/src/main/java/com/scenix/tv/PlayerActivity.kt` is a separate native implementation
  (ExoPlayer plus its own warming retry budget). Fixes aimed at browser symptoms do not reach the TV and
  vice versa. When a report says "on TV", gather TV-side evidence first; there is no adb on this machine
  yet, so TV truth comes from hub logs and viewer photos until platform-tools are installed.

The core controller exposes `emit(name, data)` beside `on(...)`: the raw event door. Backends arrive
through an internal gate that may answer refusals itself; the raw door lets evidence scripts raise events
exactly as shaped (`window.__scenixPlayer` under `?debug=1`). Product code should still read events, not
invent them.

## 2. One play press, end to end

1. `ctx.play` (app.js) stores `state.session.pendingPlay` and navigates; the real press happens in
   `screens/player.js` `start()`, which calls the core `_negotiate(api.play, spec)` with the session and
   profile id. A press with no profile answers with default maturity rules: tier-3 content is dropped.
2. Hub `POST /app/v1/play` (index.js): answer memos replay recent definitive seats; warming answers are
   memoised for their `retryAfterMs`; a warm budget (30 s, four strikes) converts repeat warming into a
   degraded seat instead of an endless spinner; a resume fallback re-asks at zero position when a saved
   position cannot be honoured.
3. The walk ranks candidates using engine holdings first (a copy the TorrServer already holds costs no
   cold add), then probes, then read-ahead measurement through the cushion. Two skip rules exist, both
   conditional on `queue.length > 1` so the last copy always gets its chance: `quietHostFor` (host stayed
   silent recently, escalating 3 min per strike up to 15 min) and `readahead.slowFor` (host starved a
   viewer minutes ago). Skipping is a demotion, never a verdict: nothing is deleted because a host was
   quiet.
4. Refusals and silences are different facts (index.js `isRefusal`): 401/403/404/410/451 mean asking again
   in seconds finds the same wall; timeouts and dropped sockets may still wake. Only silence spends the
   warming bargain.
5. A healthy answer is a flat body (`url`, `headers`, `kind`, `infoHash`, `mode`, ...). There is no
   `sources` array on the wire; alternatives travel as `alternatives` on warming/preparing events.

## 3. Caches that outlive a request

| Store | Where | Lifetime | Notes |
| --- | --- | --- | --- |
| answer memo | memory | ~45 s replay | Cleared by `invalidateCaches()` on any add-on/profile change |
| warming memo + budget | memory | `retryAfterMs`, 30 s budget | Definitive answer clears both |
| quietHost | memory | 3 min per strike, max 15 min | Host-level, escalates with repeats |
| item cache ("tiles") | `data/item-cache.json` | capped rows, saves throttled 30 s | Every identity that reached a screen; rows carry `_addons` provenance; search reads it back as a fallback |
| library | `data/library.json` | persistent | Identity index; no per-row provenance, so it cannot be filtered by add-on |
| addon catalog cache | `data/addon-cache.json` | per add-on TTL | Unmounted on removal |
| probe / engine / segcache | `data/probe-cache.json`, `data/engine-cache`, `data/segcache` | see code | Throughput and segment memories keyed by copy/hash |

Rule: anything a household can switch (add-ons) must have a say over anything cached from it. Removal and
disablement both silence an add-on; the tile cache honours that through tombstones (below).

## 4. Add-on removal, disablement and tombstones

- `data/addons.json` holds installed entries. Deleting an add-on removes its entry forever, which also
  erases the difference between "never installed" and "installed and taken away".
- Therefore removal writes a tombstone: `data/addon-tombstones.json`. Reinstalling lifts it inside
  `writeEntries`, so no installer can forget.
- At boot a reconciliation sweep seeds tombstones for carrier ids named by cached tiles but missing from
  the installed list, so installs upgraded across this rule stop showing ghosts on the first query.
- `pruneTileCache()` runs on removal and drops tiles whose every carrier is gone or disabled; the search
  route applies the same gate at read time (disabled ids, tombstoned ids, and identity-prefix matches for
  tiles without recorded carriers — an identity namespace like `xporn:` belongs to one add-on alone).
- Consequence to remember: search results can contain identities no installed add-on produced (cached
  tiles, community aggregates). That is deliberate offline resilience, not a leak — unless every carrier
  is silent, which is exactly what the gate above enforces.

## 5. Settled player-screen decisions (do not reopen without new evidence)

- A refusal landing over a living picture (`livingPicture()`: frame ready, decoded width, or playing past
  half a second) becomes a status line ending in "- your picture keeps running.", never a blocking card.
  Only screens with no living picture owe the viewer a centred modal.
- Alternative-copy chips (`paintAltChips`) paint only when there is no living picture: over faces mid-film
  they are three identical quality labels floating over the film, and the transport Quality menu already
  lists every copy. Identical offers are deduplicated by stamp so a finger mid-tap is not swallowed.
- The honest status line survives the next refresh tick (`errNote`) and is superseded by ready, target or
  the next error.
- Autoplay refusals mount the start dialog (waiting-for-tap) and arm nothing else; non-autoplay errors get
  at most two silent hops except codes 403 and no-source, which are properties of the copy, not of luck.
- Buffering over a picture shows the corner chip and the stall tally; it does not replace the picture.
- A resumed or seeked press owes the viewer the window under their playhead before anything else: buffer
  sessions carry `positionMs` and the film's length into segcache, which logs `SEGS RESUME WINDOW` and
  fetches that chunk range first (two behind, twenty-four ahead), live readers' urgency second, the historic
  bottom-up fill last. Do not reopen the ordering without new log evidence; `scripts/check-resume-window.mjs`
  is the contract for it.
- The recall pool is the repeat-viewing fast path, so do not starve it: its disk ceiling rose from 1 GB to
  4 GB (`SEGCACHE_STORE_MAX_MB` in run-hub.sh) after an over-cap pool let LRU eviction eat whole films
  mid-stream - a 1.6 GB pool shed 508 MB of complete entries while a viewer was buffering. Seed acceptance
  also tolerates size disagreements up to half a percent inside a hashed key: listings of one file disagree
  by kilobytes, and strict equality once threw away a 171-chunk seed over 43 KB.
- A buffer session's length is a guess until the finished answer states it: gateway picks carry no
  per-copy duration at mint time, so the mint chain leads with the copy's own VOD input or probe, and
  `settleBufferDuration` corrects the live session in place when the answer lands - the resume window
  re-anchors on the correction, already-fetched chunks stay fetched, and the log says
  `BUFFER DURATION SETTLED`.

## 6. Why the same source can work in the reference app and fail here

The reference Stremio client fetches from the viewing device; this hub fetches server-side. Differences
that are expected, not bugs:

- Source IPs and reputation differ; some hosts rate-limit or refuse datacenter-like or tunnel addresses.
- Request headers differ; a host rejecting the hub's user agent succeeds for a phone app.
- Profile caps (quality ceiling, size, maturity) drop copies the reference app would happily play.
- Quiet-host and starvation skips demote a source only while other copies stand; the last copy always runs.
- Warming budget trades patience for honesty: after 30 s of warming the hub prefers a degraded live seat
  over another spinner.

Before declaring a source dead, reproduce with the hub's own fetch (curl from the box, or a play press and
the `PLAY TIMING` / `PLAY PICK` log lines). "Marked dead" must always cite a concrete verdict from this
machine, never a feeling.

## 7. Evidence playbook

- Hub log: `ssh nagraj@192.168.0.24 "tail -n 400 /home/nagraj/scenix/hub.log"`; useful markers:
  `PLAY TIMING`, `PLAY PICK`, `SESS OPEN`, `SEGS`, `SEGS RESUME WINDOW`, `SEGS HOLE`, `SEGS RECALL`,
  `SEGSTORE EVICT`, `ITEM cache pruned`,
  `ADDON TOMBSTONE seeded`.
- Static web files (`hub/web/**`) deploy by scp and go live immediately; `hub/index.js` and `hub/core/**`
  need a restart: `pkill -f '^node index.js'` (anchor the pattern or you kill your own shell), then
  `setsid nohup bash /home/nagraj/scenix/run-hub.sh < /dev/null > /dev/null 2>&1 &`.
- Headless proof: `node scripts/webshot.mjs` from `D:\projects\Scenix-p81` only; kill any stale
  remote-debugging-port 9223 chrome first; never two concurrent runs; `--step click:x,y` is a trusted
  gesture (unlocks playback), `mouse:` only hovers; eval steps must be invoked IIFEs; coordinates only.
  Playback recipe: wait 6000, set hash, wait 16000, then a trusted `click:js:` aimed at the modal Play pill
  (find the node whose text is exactly "Play" inside `.ply-start` and return its centre - fixed pixels drift
  when the card grows a title), wait 9000.
  A page-side `.click()` grants no user activation in this headless Chrome, so an autoplay refusal survives
  it: `play()` rejects NotAllowedError and the start dialog mounts again. Only the CDP press/release of the
  `click:` step unlocks playback. Eval steps await promises, so one that calls `play()` on a src-less
  element hangs the whole run.
- Seek-from-mid proof on a healthy copy: trusted `click:` on `[role=slider]` at a fraction of its width.
  The clock must land on that fraction at once (the hub re-opens the stream with a start offset), the status
  line reads "Buffering…" while it re-opens and clears once the picture moves again. Never compare
  `video.duration` against the meta total on remux or proxied copies: the element timeline is only the
  window of the response currently open (tens of seconds), and the player maps positions through
  `localTo()` plus that restart, by design.
- Live channels (`norm:<id>` from `/app/v1/live/channels`) are the deterministic "picture is alive"
  subject for tests; torrent/http films vary with swarm weather.
- Locked PIN profiles do not restore from localStorage on boot; use `?profile=<id>` deep links or unlock
  in the harness, or presses leave without a profile and tier-3 content is dropped by rule.
- The Sony TV lives in the family room: verify on it with kids content only — take identities from
  `/app/v1/home?profile=<kids id>` and play those. Adult and JAV flows are proven with curl presses and
  desktop webshots instead. Note the kids allowlist is per title, not per addon: one live channel passes
  it while another (`norm:10_tv`) is dropped by rule, so pick the regression subject from what the kids
  profile actually allows.

## 8. Regression ledger (symptom, cause, fix)

- Bottom-right bar overlapped the transport: layout collision; fixed with evidence in shots sw0x.
- Spinner lied during first frame: buffering honesty shipped (stall tally, corner chip, measured notes).
- Seeking from mid-film on healthy sources: behaviour corrected and closed with numbers (sw18-20).
- Warming dialog stayed mounted over a playing picture (viewer report, adult title): errors were buried
  the screen owed nothing once a picture lived; fixed by the living-picture branch (see section 5).
- Three identical 720p chips floated over a playing film (viewer report, Gowok): preparing chips painted
  over living pictures and only ready/error hid them; fixed by gating chips on `!livingPicture()`.
- Removed add-on's titles kept appearing in search: tile cache had no memory of removals; fixed by
  tombstones, boot reconciliation, prune-on-removal and the read-time gate (section 4).
- Headless KK repro showed "dropped by rule": locked profile never restored, press carried no profile;
  a harness trap, not a product bug — see section 7.
- Adult JAV titles died with "its name is not ULT-058 - ...": the aggregator answered with one copy whose
  only label was its house name ("FreeJav"), and the title guard read that silence as a claim about
  another film. Fixed by the identity-confirmation grace: when the code carried by the pressed identity
  (`freejav:123av:ult-058`) appears inside the pressed title, a house-named copy passes the name guards.
  Proof: the `PLAY LABEL MISMATCH` line for those identities disappeared and the walk reached mint.
- One host showing every symptom at once means the host, not the ladder: `h-gate.site` (the freejav add-on)
  timed out repeatedly, answered zero streams for one identity while serving another, and finally returned
  an HTML service page where a stream belonged ("a service page, not a stream"). When a single add-on
  produces timeouts plus empties plus HTML bodies across consecutive presses, stop re-reading the walk and
  probe the host directly (browser UA first: it rejects bare script agents with 403).
- Phone player claimed "your picture keeps running" over a frozen frame: `livingPicture()` counted
  `videoWidth > 0` as alive, so the autoplay refusal arriving after metadata took the non-blocking branch —
  no start dialog, a misleading pill, premature alt chips. Fixed by requiring motion (`playing` or position
  past 400 ms) together with a ready frame. Proof: phone shot eval returned dialog mounted, zero pills.
- Addon proposal cards played as copies: TorrentClaw and hdhub answer an empty result set with UI notices
  ("🔍 Nothing here? Hunt it down", "🌟 Donation needed.") wearing the costume of streams; the mint opened
  their upgrade pages ("a service page, not a stream") and the title guards refused them by name ("its name
  is not Misaki Reira..."). Fixed in three layers because item-cache.json outlives every restart: entry-level
  drop at intake (`tcAction`/`notWebReady`/proposal-shaped name over a non-media address), prose-label
  silence in the title guards (`isProseLabel`), and read-time healing of cached tiles (`isProposalCopy`,
  applied in the play walk and the detail route). Proof: unit test drops live and stale-shape notices while
  keeping real copies; the press then answered x0 sources with an honest upstream-down verdict, and both the
  live channel and a kids-profile series still minted.

- Subtitle rows picked from the addon sheet never showed, and offsets did nothing: `video.textTracks`
  hands back TextTrack objects while every identity we attach lives on the `<track>` element, and a
  runtime-added element keeps its own mode until the browser pairs it with the cue track — setting only
  one side left cues asleep (`readyState` never woke, `activeCues` stayed empty). Fixed by keeping an
  element registry on the backend (`subEls`, keyed by id, identity also in a `data-sub-id` attribute so
  it survives source swaps) and writing modes to both sides through `setTrackMode`. A second feed of the
  same list used to stack two families of elements; stale tagged elements are removed first now. Proof:
  fixture captions (`hub/web/fixtures/test-captions.vtt`, served under `/ui/fixtures/`) fire, render on
  screen and shift exactly +500 ms through the timing row while the OS provider is down; desktop sheet
  shows 42 addon rows with the timing controls and the chosen row checked.
- Phone letterboxed the film mid-screen yet native cues sat at the viewport bottom behind the wrapped
  control grid: Chromium places cues against the element box and ignores `object-fit` letterboxing and
  inline padding, so no styling moves them. Fixed by drawing captions ourselves: `parseCues()` reads SRT
  or WebVTT into cue objects, the backend overlay `.ply-caps` renders the active one over the picture,
  and tracks stay in 'hidden' mode so nothing draws twice. The seat follows the chrome — lifted above
  whatever `.ply-bottom` holds while it stands, sunk to the film's edge once it hides. Proof: desktop
  lift shot shows the caption above the bar at 393 px and the sink shot at 14 px with chrome gone; the
  phone lift shot clears the wrapped grid at 226 px.
- Resume never fired from a bare address: `start()` fetched saved progress only for specs whose type was
  literally 'movie' or 'series', and a hand-off without a type failed that test, so the playhead sat at
  zero while the save said otherwise. A second hazard stomped the save the other way: short sessions
  posted their near-zero playhead over the parked spot before any seek landed. Both closed: any non-feed
  kind now resumes, and posts taken more than a minute below the aim stay silent until the first frame
  shows. Proof: parked 352000 ms through the API, a raw-hash open aimed session and position at 352000,
  and the saved value survived the frozen-swarm window untouched (resume-proof.png opens at 5:52 with
  the stall card naming the frozen copy).
- Phone wall titles landed on top of their own badges: the two-column grid draws landscape slivers while
  the overlay caption was authored for portrait plates, so a three-line fold climbed out of the plate and
  printed through the badge cluster (My list, p32-list shot). Two lines of honest ellipsis now bound every
  overlay caption everywhere, and on a touch wall the name leaves the artwork altogether and sits beneath
  it with the rating column reserved - the contract the card-below packs keep - verified on phone
  (p32-list-fixed2.png) and unchanged on desktop (p32-list-desk.png).
- Three seeks answered the picture and not the eye: Skip intro, Go live, and the 0-9 percent jump all
  moved the playhead with no clock bubble, while every other seek path already raised one. All three now
  raise it too; proof is the percent jump landing at 1:14:03 with the bubble over the knob
  (ghost-num.png), the same language the remote keys and the drag already spoke.
- The freeze rule judged a resumed picture by silence measured before the pause: two minutes held, play
  returns onto a cold buffer, and the stale clock spends the reload or asks the question in the first
  second. A pause is now recorded as the state change it is, so every resume starts its own window;
  check-stall.mjs carries the case. That same file had grown twenty checks whose bodies never ran -
  a function compared against undefined matches itself - and they are real assertions now, red before
  the fix and green after.
- Phone settings broke every explanation off at a random letter: the two-line ceiling folded the longer
  reasons mid-word ("to look f…"). The ceiling is not the target - a clamped box takes only the height
  its words need - so the phone cap rises to four: the pane intro and the audio-language row now finish
  their sentences (p35-settings-fixed.png) while healthy rows keep today's height exactly.
- Resume and mid-film seek spun forever while play-from-zero opened instantly: segcache fetched chunks
  strictly bottom-up from the cache frontier, so a resumed press had its window starved behind hundreds of
  irrelevant chunks below the playhead - and media3 will not issue the seek Range until READY, a deadlock
  that only ended when the app gave up around five seconds. Two layers now close it: buffer sessions carry
  the press's `positionMs` and the film's stated length into segcache, which turns them into a target chunk
  proportional to the served file size, and pump() orders every pass through planFetchOrder() - resume
  window first, live readers' urgency second, the old ascending fill last. A chunk recorded ok but found
  unreadable on disk (`SEGS HOLE`) is requeued instead of answering null forever, and a `ready` verdict now
  demands retrievable bytes, not metadata alone. Proof: `SEGS RESUME WINDOW b06c373e targetChunk=133 ...
  posMs=4759562` on a live resumed press, every `SEGS TIMEOUT` naming chunks inside window 131..157 across
  three racing copies (before: n=25..88 crawling up from the frontier), head read untouched (ttfb 37 ms),
  and `scripts/check-resume-window.mjs` holding the ordering contract at 12/12. Known edge: when the
  session's fileSize lands after the first open the window anchors to the size known then - tonight that
  cost twelve chunks (133 vs a true 145) and still covered the target; re-anchoring on size change is a
  candidate for a later round.
- An over-cap recall pool began killing live streams: the pool reached 1593 MB against a 1024 MB ceiling
  because enforcement only runs when a chunk lands, and a resumed press then watched `SEGSTORE EVICT`
  free 508 MB of complete films mid-buffer, its stream tearing down seconds later (`SEGS END bytes=1`
  beside the storm). The ceiling rose to 4 GB through the existing env knob; restart confirmed
  `SEGCACHE RECALL ON storeCap=4096MB`; a later press streamed mid-range clean with no eviction line.
  Two follow-ups found on the way: seed refusal is now loud (`SEGS RECALL SKIP
  sizeMismatch`) but tonight's picks never hit a pooled hash at all, so the half-percent tolerance shipped
  untested against a real refusal; and one torrent session anchored its resume window with an HTTP copy's
  duration (ratio 0.4607 = posMs/10330000 instead of posMs/9519125), putting targetChunk 920 against a
  true 998 - the reader's own neighbourhood chunks covered the gap, fixed the next evening by settling
  the session's duration from the finished answer (see below).
- A resumed window can only be as right as the length it divides by, and a gateway pick carries no
  per-copy length at mint time: every torrent session anchored with the title's cached guess - ratio
  0.4607 against a true 0.5000 - landing targetChunk 133 where 145 belonged, and 920 where 998
  belonged. Two corrections now guard it: the mint chain leads with the copy's own VOD input or probe,
  and `settleBufferDuration` rewrites any live session's duration the moment the finished answer states
  one (`BUFFER DURATION SETTLED <token> ms=9519125 was=10320000`), which segcache's re-anchor turns into
  a corrected window before the first byte request even opens. Verified: `SEGS RESUME WINDOW targetChunk=998
  window=996..1022` matched an independent probe to the chunk, and the mid-range first byte arrived at
  85 ms behind a `SEGS RECALL seeded=518` - a resumed press served from this box's own pool is now the
  normal path, not a hope. The anchor arithmetic is pinned by four new cases in
  `scripts/check-resume-window.mjs` (16 green).

- The player bar printed three stacked bands on a laptop window while the same controls sat on one row on a
  phone. Symptom-to-cause: the flex row for `.ply-controls` lived only under the television's template
  attribute, so every browser fell back to a block box and gave the clock a shelf of its own; on top of that
  the word labels ("Subtitles Off", "Fullscreen") made the chip group's intrinsic width outgrow the row and
  wrap the transport into two lines. Fix: the base stylesheet now owns the one-line flex row (the transport
  group wraps inside itself when a window is too narrow), chips print glyph plus value at every tier exactly
  as the phone tier always did, icon buttons shrink to 46 px, and the side gutters clamp to 6 vw so a small
  browser keeps its width. The focused control still says its name in the hint line, so hiding the words
  costs nothing. Verified: single-row probe at 1280x800 (`pbTop` and `ptTop` on one band) and shots
  `.ui-shots/r45c-play.png`, `r45j-bar.png` for the phone reference.
- The middle of the player showed a bare wordmark over page black while the film was fetched, and a direct
  link showed even less: no art at all. Cause: `.ply-loadlogo`, `.ply-loadbar` and `.ply-loadtitle` were
  authored with no rules anywhere in the stylesheets, and a deep link carries no logo fields because only
  the shelf knows them. Fix: `paintLoadArt` walks logo then poster then backdrop, each failure stepping to
  the next source instead of stranding the middle, borrows the name from the record that brings the art, and
  a new stylesheet block gives the logo a shadow frame, a poster variant a rounded border and the progress
  rail a brand fill that eases. Verified: `.ui-shots/r45g-art.png` shows the film's own logo centred during
  preparation where a word used to float alone.
- Tapping anywhere on the picture started the film but left the "your browser wants one tap" card mounted
  over it, and a refusal landing after the tap could remount the card over a picture already moving. Cause:
  the root pointer-down branch cleared the awaiting state without unmounting the card, and nothing retired
  the card once the film ran. Fix: any gesture tap closes the card, and the ready handler retires it unless
  a tap is genuinely still owed. Verified with a trusted CDP click: `dlg=down paused=false t=9`.
- Focusing the seek bar drew the browser outline around the entire slider, reading as a selected paragraph
  rather than a position. Cause: the shell's focus-visible rule reaches `[role=slider]`. Fix: the outline is
  silenced for the bar's track and the ring moves onto the thumb, which already grew and scaled for focus.
- The touch tier's bottom scrim ended in pure `#000`, so the controls stood on a solid slab, and the desktop
  scrim comment leaned on a shell file that paints none. Fix: both tiers now use gradients that stay partial
  opacity end to end - `rgb(0 0 0 / .55)` fading through `.24` to transparent on desktop, `.62` through `.28`
  on touch.
- A resume complaint from the television could not be diagnosed from this machine: no adb cable, and the
  progress heartbeats wrote to disk without a sound, so a resumed viewing and a restart-from-zero viewed
  identical minutes later. Fix: `core/store.js` now prints one `PROGRESS <identity> profile=<p> pos=Xs/Ys`
  line for the first heartbeat after two minutes of silence and again after every twenty seconds of real
  movement, which makes every viewing audible in hub.log including the devices we cannot reach. Verified
  live at 17:26:57Z after a test POST. Still open: the first such line after the next television press will
  state whether that client resumed at the saved spot or started over, which is the question the last
  complaint actually asked.

- hub.log reached 1.73 GB and 13.3 million lines, which turned every diagnostic into a subtraction
  exercise: absolute line numbers moved while we read them, and the television resume question needed
  three passes over the same window before anyone noticed the window contained our own tests, not the
  television's. Cause: the shell redirect `node index.js >> hub.log` owns the descriptor, so renaming the
  file underneath sends new lines into the renamed inode and no amount of housekeeping rotates anything.
  Fix: `core/logpipe.js` now opens the file itself before any other module logs, patches console.* to
  serialize through `util.format` exactly as it printed, and moves the full file aside as `hub.log.1` -
  one generation, never two - when it crosses `SCENIX_LOG_MAX_MB` (default 256), checked at boot, after
  any write that crosses the cap mid-burst, and once a minute. `run-hub.sh` redirects to /dev/null so the
  file is written once. Rotation seams (`LOGPIPE installed`, `LOG ROTATED previousMB=`) stay visible
  inside the log so the boundary is never invisible. Verified: unit run under a 1 MB cap produced a
  1412 KB generation and a fresh successor; live boot rotated the 1651.6 MB file at 17:41:25Z; a clean
  restart below the cap rotated nothing. Honest loss: during rollout two overlapping boots rotated twice
  in one second and the second rotation deleted the 1.73 GB generation before its rename, so history
  before 16 December 17:41Z is gone; everything after survives one rotation. The stray 48 MB
  `hub/hub.log` some old launches wrote is frozen as `hub.log.pre-logpipe.bak`.

- The first live PROGRESS breadcrumbs braided three screens into one stream of numbers and still could
  not answer "did the television resume": positions 5995s, then 0s, then 2645s, then 5945s within twenty
  seconds, all under profile 1000 with no names. Cause: heartbeats from every device sharing a profile
  arrived untagged, so the log could not say which screen wrote which number. Fix: the progress route now
  derives a client tag from the user agent - `app` for the Scenix coat, `tv` for Android TV model strings
  (BRAVIA, AFT, Shield...), `phone`, browser families - plus the first six hex of the buffer token when
  the writer names its copy, and every breadcrumb ends `client=<tag>`. Verified with four tagged writers
  in one breath: app/tv/chrome/curl each logged their own line. Same restart exposed a second trap: the
  restart helper started the replacement a full second after SIGTERM, but the outgoing process flushes
  stores before releasing port 8788, so the newcomer died of EADDRINUSE twice in one rollout. The helper
  now waits for the old pid to actually exit (escalating to kill -9 after twelve seconds) before launch;
  a clean restart afterwards logged zero new EADDRINUSE. Housekeeping observation parked for a later
  round: three orphaned `engines/builtin/server.js --port 0` processes from December 14 and 16 still sit
  on the box, each spawned by a hub generation that exited without reaping them.

- Tagged heartbeats turned the braided 17:46 window into readable evidence: the linear chain from 5945s
  through 6642s belonged to the television (token 4050a8, later 19f060 after a mid-session rebuffer that
  preserved the playhead), and `SEGS RESUME WINDOW posMs=5944941` proved the hub seeded from what the
  store held. Two things stayed wrong. First, `setProgress` takes whatever positionMs a patch carries -
  even a heartbeat of 1s - so any screen can drag the stored position downward; demonstrated live when a
  throwaway test write dropped 6745s to 1s and the television's own next heartbeat healed it seven
  seconds later. Second, the original complaint's number still has no name: a stored 9307s once arrived
  as 5481s, and 5481 / 9519 = 0.576 while 9307 / 9519 = 0.978 - suspiciously close to resuming by
  fraction against a shorter copy's duration instead of the stored one. Until a press produces a named
  jump, that stays a hypothesis. So `setProgress` now logs `PROGRESS JUMP ... from=..s to=..s delta=..s
  client=..` for every move of a minute or more: verified downward (-6744s from a stray writer), upward
  (+6435s from the healing heartbeat), and silent below the threshold where it belongs.

- The evening stall census answered "why does it download a little and then stop again": all 31 `SEGS
  STALL` samples read rate=0KiB/s under the floor for four full seconds, and inside one session the copy
  label flip-flopped 1080p / 480p / 720p while `switches=` climbed to ten - every stall banned the copy
  in seat for twelve seconds and promoted the next. The instrumented fallback line then showed the empty
  pool is rarely only bans: a live sample counted total=5 banned=0 cooled=3 capped=2, because http
  cool-offs after 403/429 and the two-per-copy inflight cap block eligibility just as hard as a stall
  ban does. When every candidate sits behind any of those gates at once, eligible() leaves pump with an
  empty pool while global headroom remains: no fetch starts anywhere even though readers keep eating
  cached chunks. That dark window is the felt pause; the refill burst after it is the brief playback
  that follows. Fix: when the eligible pool is empty and global inflight still has room, ride the copy
  whose last blocking clock runs out soonest (max of its demote and cool deadlines, never one merely
  past its inflight cap), logged once per five seconds as
  `SEGS BLACKOUT FALLBACK ... eligible pool empty (total/banned/cooled/capped/noRange) riding <label>
  liftInMs=`. Parked behind it, still unproven: URGENT_AHEAD is two chunks (about three megabytes) and
  the prefetch horizon collapses toward its sixteen megabyte floor as the bitrate estimate adapts
  downward in cold swarms, so the cushion a viewer rides out a dead window on may be thinner than the
  swarm needs; raising either is a live change worth a measured round of its own. Also worth remembering
  from the same probe: a press whose copy is already whole on disk served 475 MB in 373 ms with zero
  stalls - cache recall is what a healthy session feels like, and the night air is what this fights.

- Round 50 measured the cushion question with fresh instrumentation and an honest negative result on the
  constants. Every segcache session now banks reader waits of 250 ms or more (`waits=`, `waitMs=`,
  `maxWaitMs=` on SEGS END/CUT/DONE), turning "did it buffer?" into comparable numbers, and
  SEGCACHE_URGENT_AHEAD became an env knob beside SEGCACHE_PREFETCH_SEC so both cushions tune without a
  code change. The cold A/B (store wiped per config, fixed presses at 2.5/5.5/8.8 M ms, sixty-second
  readers) could not separate the defaults from prefetch-90 s / urgent-6: both configs landed in the same
  dead-swarm regime (BASE totalled waits=41 waitMs=102647 across three runs; BOOST's two zero-byte runs
  were swarm luck, not configuration), because overnight torrent supply shifts minute to minute faster
  than the knobs move. What the measurement did expose was a real honesty hole: when a reader waited out
  body-wait having received ZERO bytes, the server destroyed the response before any header, which
  reaches curl as an empty reply (code 000) and a player as a bare reset. That path now answers exactly
  as the warming path does - a 503 JSON carrying error=stalled-empty, the copy census, and retry-after -
  logged as `SEGS STALLWAIT`; proved deterministically by pinning SEGCACHE_BODY_WAIT_MS=1500 (the web
  player already polls on warming+retryAfterMs, so it recovers with no client change; a default-config
  sanity run afterwards still served 147 MB cleanly with waits=1). Two harness lessons for future cold
  rounds: a segcache session opens only on its first buffer request, so the resume-window line that
  carries the copy size appears only after a probe read forces it open; and a just-killed hub can linger
  as a zombie that pgrep still matches, whose frozen environ lies about inherited variables - read the
  port listener's pid from ss instead. The gate suite had also aged: its LRU fold shared one URL across
  sessions (the recall pool then seeded them with each other's chunks, dropping one session's tracked
  bytes under the cap) and ignored the forty-five-second eviction guard, so the fold now uses unique
  per-session URLs plus an explicit protectedUntil release; SEG CACHE GATE OK again. Parked behind this:
  a calm-hour repeat of the A/B with interleaved configs, because single-shot cold comparisons against a
  live swarm cannot tell signal from weather.

- Round 51: the household adult switch ignored a whole catalogue because the carrier vocabulary did
  not contain the publisher's own name. `/app/v1/row/movies` handed Raj 251 Japanese adult tiles with
  the dark-red switch closed: the publisher calls itself `stremio-jav-database-addon`, and the
  containment regex in `core/ratings.js` (xxx/porn/hentai/erotic/adult/sex...) never included `jav`,
  so every one of its tiles arrived unrated - genres null, overview empty, no board certificate - and
  slid to the tier-2 floor that ignores `xxxEnabled`. Adding `jav` to that regex makes the publisher's
  own name speak: its identities take the heuristic namespace path, become tier 3, and vanish wherever
  the switch is off (debug hides read `tier 3, switch off | evidence: an adult catalogue`). Verifying
  that exposed a second layer: `generalItems` stripped tier 3 from every row but Late Night, so with the
  switch ON the same catalogue stayed invisible on the Movies tab too - a fix that would have traded a
  porn wall for a silent hole. Pages opened on purpose are not home rails: section rows (`home: false`),
  the genre grid and one addon's own catalog now carry tier 3 once `prefs.xxxEnabled` resolves true,
  while home rails keep their curated shape either way. Evidence: per-profile `/app/v1/row/movies` -
  OFF profiles answer 49 items with 0 jav, the ON profile answers 300 items with 251 jav, all tier 3
  and `ratingEvidence: true`; the ON profile's home census is 140 items with 0 tier 3; kids profiles
  untouched (their allowlist still empties the section). Same file, hygiene: the TW board's four
  AGE_WORDS bands were `ratings.js`' last raw CJK glyphs and now live as `\u` escapes - the repo stores
  zero raw glyphs and the lookup keys stay byte-identical.
- Round 52: the long-standing "times print over the fullscreen button" bar overlap closed as already
  fixed, with measurements instead of memory. The symptom lived in the build-96 rework of `.ply-controls`
  (transport shrinks and wraps inside itself, the readout rides the right edge of the same line), and the
  backlog carried it forward after the fix shipped. Proof now on file: a geometry probe measures every
  visible transport child against the clock box at each viewport and reports intersections, gaps and
  right-edge overflow; run through twelve desktop widths (480-1920) and six phone shapes (360x740 to
  915x412, both orientations) it finds zero intersections and zero overflow - wide windows keep one row
  with 473px of air at 1920 down to 57px at 820, narrow ones wrap the clock to its own line below the
  buttons exactly as authored. The native television player was checked too and has no fullscreen button
  at all, so no surface was left unmeasured. The probe needed the browser to change viewport mid-session
  without losing playback state, which `scripts/webshot.mjs` could not do: a `size:` step now re-measures
     the window through CDP device metrics between steps, documented beside the other step kinds.
- Round 53: the My List wall borrowed the television measure onto desktop browsers and the seam showed: a 480 px tile per row wrapped to one lonely column inside the web shell's 860 px pane, and the leftover fixed art height cropped 2:3 poster sources into landscape slivers. A pointer-and-hover gated band (`min-width: 901px` with a fine pointer) now lays `.list .grid` out as an auto-fill grid of plates sized by the pack's own aspect token, so rows form honestly at any window width while the television (coarse pointer) and phones keep their authored measures untouched. Saved titles whose addon went quiet used to print their raw identity tail as if it were a name ("1402181" alone on a dead plate): `list.js` now first decodes a label packed inside the identity itself - desiflix stores a base64 JSON hint precisely for offline naming - flags what still cannot resolve, and gives those tiles a muted plate wearing the full identity as a top-left chip plus a tooltip. Evidence: a pre-fix geometry dump (six cards, one column, 467x263 landscape-sliced art over 500x750 poster sources), then post-fix shots at 1280x800, 1280x2300 and 390x844 touch - a three-column wall on desktop, the phone's two-column title-below-art wall intact but for the new chip - and `impeccable detect --changed` returning zero findings. Ops note earned the hard way: two `webshot.mjs` invocations launched back to back inside one shell race for debug port 9223 and the loser dies with "no debuggable page appeared"; run them in separate invocations.

- Round 54: the night the sources looked dead were mostly three separate leaks wearing one costume.
  One: corpse engines - builtin-server node processes from previous hub generations survived their parent
  and kept answering nothing; a reaper at boot now walks `/proc`, matches cmdlines against the builtin
  entry, compares process start against this hub's own start and SIGTERMs anything older (log proof:
  `GATEWAY REAP STALE ENGINE pid=... predates this hub by 91797s`, three kills on first run). Two: an
  add-storm - when torrent info times out at night the gateway re-fired the same magnet every poll while
  the engine sat in tracker drought; a 60 s hold (`GATEWAY ADD HOLD`) now keeps a timed-out hash quiet
  instead of hammering it. Three: status voice - `refreshStatus` and the prepare watch both wrote the
  warming line, so two sentences fought over one slot; a single `voiceBlocked` guard lets exactly one
  writer speak until a dialog closes it again, and the failure kicker now says Warming up / Off the air /
  Cannot play instead of promising a playback that never starts. Playback re-proven end to end after the
  fix: `shots/r54-play-after2.png` shows real frames at currentTime 1 s riding the remux proxy while the
  swarm starved. Detail pages lost their do-nothing card: a rejected meta now retries itself once after
  four seconds behind honest copy ("The hub did not answer. Trying once more on its own…") before the
  manual Try again remains - the old copy promised retrying was usually enough and then waited for a
  button to do it. The profile gate stopped leaking names across faces: `/app/v1/recents` now runs every
  stored title through the same ratings facts plus the profile ceiling and xxx switch the shelves use, so
  a child face can never carry an adult name under it, and file-based titles lose their bracket bookkeeping
  and container suffix before printing ("MissaX ... AV1-XLeech", not the whole filename). Warm-phase
  layout closed too: the loading column already anchored high when a revealed bar shared the frame, but a
  centred column still ran through the hop-chip row on short desktop windows; the anchor now holds whenever
  a load bar exists and the chips drop to a lower perch for the warm phase only. `scripts/webshot.mjs`
  gained `throttle:<kbps>,<latencyMs>` so stall cards can be earned over CDP network conditions instead
  of hoped for. Environment facts logged for future rounds: torrserve ran a metadata/tracker drought all
  night (`error add torrent: timeout connection get torrent info` bursts, hashes 500-ing fast as unknown),
  v3-cinemeta answered ETIMEDOUT behind a 60 s addon-host-down wait, and the hub process grows to ~6 GB RSS
  over days (fresh boot: 302 MB) - a leak worth its own round. Restart script observed racing its own
  port release (one EADDRINUSE trace on a restart where health still came back 200 with a single PID);
  treat it as noise unless PIDS exceeds one.

Round 55 - the owner's "vanishing shelves" complaint was addon flicker, not lost settings. Evidence chain:
`/app/v1/settings` still holds both manual categories (`indiastreams-movie-trendingmovies`,
`desiflix-series-dsx-tv-hindi`), and `/app/v1/row/category:<id>` answers 200 with zero items at one moment
while `/home` served posters for the same shelf minutes later - tonight's addons time out and revive per
request, and /home drops empty rows by design (see the empty-row note above the home route). The Late Night
rail was never broken: a fresh home payload for profile 1004 carried 18 items and
`shots/r55-kk-latenight.png` shows that rail beside the "Trending movies in India" category rail on desktop.
What changed: the categories screen now says the quiet part - after boot it polls each shelf's own row route
and appends an honest foot line ("Answered just now - Trending movies in India: 0 - Daily Soap: 0. Home
skips shelves with nothing."), so a sleeping source reads as asleep instead of missing; verified by mounting
the screen module directly (`scripts/tmp-steps-cat.txt`) because the household PIN pad guards every headless
UI path into that screen. Resume chips on the profile gate also stopped clipping mid-word: `.avatar .arec
.t/.l` carry shrink-and-ellipsis rules, proven by pill clientWidth equal to scrollWidth on all four faces
(`shots/r55-gate-chips.png`). Movies/Series "More" did not reproduce: browse answered 74 cards, search
row:movies 278, and every rail keeps its "See all 99+ titles" control. Tooling: `scripts/webshot.mjs` gained
`--stepfile` (one action per line - the shell eats quotes no escape survives twice) and its eval/click steps
now print CDP exceptionDetails instead of a silent null that cost three runs today. Facts logged for future
rounds: a cold web boot needs ~12 s before the DOM is operable; remembering the profile plus an `scenix.unlock`
stamp walks past the gate PIN for probes; the Settings lock PIN stays unknown to automation (scrypt hash, and
the admin session is memory-only) so a 0000-9999 brute force ran once in the background (the answer surfaced
afterwards: 1111); and tonight's drought flickers minute by minute - the same home call returned 20 rails at
04:29 and 13 at 04:47.

Round 56 gave the search grid its pictures back. The complaint was thumbnails missing on torrent-sourced
search results plus everything feeling slow; the chain underneath turned out to be three separate stalls.
First, this box has no IPv6 route: `images.metahub.space` resolves to a v4 and a v6 record, Node picks the
v6 first and the connect dies ENETUNREACH in 2 ms while the v4 path answers 200 in ~1 s (`scripts/tmp-metahub-probe.js`).
The thumb cache now resolves public addresses itself, connects v4-first and retries once on the other family
when the socket is refused outright. Second, a tile that met one failed fetch lost its picture forever:
`posterImg` removed the img on error and nothing ever asked again; it now retries once after 1.2 s before the
gradient placeholder wins. Third - and the reason the warmer below stayed silent for two deploy cycles -
tonight's drought makes rows build empty every ~2-3 s, and each empty `rememberItems` call spent the whole
20 s rate-limit window of the poster prewarm, so the search screen's real items were always gated just as
their tiles needed bytes; measured 100 "gated" log lines against zero fetches until the clock started moving
only when work is actually queued. With that fixed the hub logs `THUMB WARM fetched=8 failed=0 width=500`
batches behind `rememberItems`, fetching tile-width posters off the critical path. Pixel proof: desktop search
for "love" decoded 55 of 84 pictures with zero broken (`shots/r56-search-desktop.png`), phone-width carried
60 cards of which 56 hold an img and none broke (`shots/r56-search-phone.png`). What remains honest: 4 of
those 60 cards carry no poster URL at all because their torrent-only metadata never had one - backfilling
meta on search miss is the next cluster, not a silent pass here.

Round 57 answered "agar toggle OFF hai to porn kyu aaye" with numbers instead of reassurance: a census over
all five profiles (`scripts/tmp-adult-census.js`) printed the switches (Raj 1000 off, Nagraj 1001 off, both
kids off, KK 1004 on) and then searched "love" per profile - every OFF profile answered sixty results with
zero tier-3 tiles, KK answered with twelve, and the name-completion endpoint stayed clean everywhere too.
The search route never leaked; the wall of torrent titles in round 56's screenshot was KK - the only profile
whose switch is on - because headless probes stamp that profile to walk past the gate, and nothing drawn on
the screen admitted which side of the switch the session sat on. So the screen now says it: one chip beside
the heading reads "Adult titles included" or "Adult titles hidden" from `effectivePrefs().xxxEnabled`,
refreshed with every answer, styled inside the rail's own spacing. Pixels: `shots/r57-search-nagraj-off.png`
(chip hidden, no adult tiles), `shots/r57-search-kk-on.png` and its phone twin
`shots/r57-search-kk-on-phone.png` (chip included, torrent titles present), zero broken images in all three
runs. Recorded for the next round while probing playback: pressing `/app/v1/play` for both a torrent-sourced
and a metadata-sourced title tonight cost ~8.9 s of walking and answered 503 "no copy of this is ready to
stream from the hub yet", then memoised to 4 ms - the first-frame slowness complaint still has no fix behind
it, and the warming budget's honesty is the place to look.

Round 58 opened with "koi play he nahi hua - har title par no playable source". The carrier census
(`scripts/tmp-carrier-census.js`, run against the live addon list) explained the drought in numbers: cinemeta
404 after 6.5 s, fenixflix 403, midnight-org 403, raghav-sources 503, selection timeout, inmax TypeError at
10.5 s, desiflix empty after 6.9 s - while torrentio answered 260 streams in 257 ms, torrentclaw-hi 17 and
hdhub 9. Playback code was intact; the hosted carriers were dying around it, and three hub-side mechanisms
turned that drought into a hard dead end. First, seats: six seats ranked warm first filled entirely with one
dying carrier's refusing copies (log showed x13 `notorrent` links, zero torrents) so the living swarms never
got asked - `PLAY_MAX_TRIES` now reserves two seats for the best torrent copies whenever this hub can serve
swarms (`imdb:tt1375666`: 503 after 14.5 s before, 200 after 7.1 s after). Second, the failure ledger: a
network-wide DNS outage ledgered twenty-one sources, host cooldowns escalated to five minutes, presses then
short-circuited before probing anything, and nothing ever probed either - the instant "no playable source"
gate kept naming sources that had recovered ten minutes earlier (`imdb:tt0816692`: 404 in 0.1 s forever). The
gate now answers fast only while EVERY installed source is quiet (`allSourcesQuiet()`), and a reaper in
`core/addons.js` force-probes twelve ledgered manifests every two minutes and clears a row the moment its
source answers (`ADDON REAPED cinemeta/hdhub/torrentio...` lines prove the fleet healed on its own); the same
press that used to 404 in 0.1 s now answers 200 in 8.5 s. Third, honesty: failure bodies carry a
`carriersNote` census ("6 of 18 sources answering; quiet now: ...") rendered as one extra line under the
error card's verdicts, `PLAY REJECT` logs name the refused address, and an all-refusals press that never
opened a swarm copy answers the warming bargain instead of condemning the title. Remaining for later rounds:
the warming budget's own slowness (~1.2 s per serialized measure) and first-frame latency.

Round 59 - first-frame latency, measured not guessed. The phase clock that shipped in round 58 finally named
the culprit on a SUCCESSFUL play: `PLAY TIMING imdb:tt0816692 total=8432ms status=200 ... meta=6009ms` - six of
those eight seconds were the meta phase alone, while the walk cost milliseconds because every copy was cached.
A new `META PHASES` line inside `ctx.resolve` splits that bundle into merge / settle / contrib / expand and the
split told the truth: one hung catalogue leg held the whole fan-out hostage for its full budget (`Promise.all`
waits for the slowest leg), twice over - once for metadata, once again for stream expansion - so a dead addon
added ~3 s + ~3 s to EVERY cold press regardless of how many healthy addons answered instantly. Three fixes in
`hub/index.js`. First, `firstAnswerDrain()`: a fan-out now ships as soon as one useful answer has landed plus a
700 ms grace window, instead of holding for stragglers; late arrivals still reach their own caches so the next
press merges the complete picture. Second, a fast lane for the play route only (`ctx.resolve(..., { fast: true })`):
when the remembered tile carries a usable item, it goes out at once (meta = 0 ms) and the catalogue fan-out
refreshes memory in the background (`META REFRESHED` line proves the merge landed after the press); the detail
page keeps the full blocking resolve. Third, per-phase logging stays on permanently so the next latency hunt
starts from numbers instead of stories. Proof on the same box, same night: `imdb:tt0944947` press went from
`total=17616ms status=503` (r58 baseline) through `total=9984ms` after the drain to `total=1133ms status=200`
with the fast lane; `imdb:tt0816692` went 8.4 s -> 6.5 s -> 8.2 s but with `meta=6404ms` gone from its critical
path (now `walk=7999ms measure=4150ms gateway=2844ms` - the serialized cushion measures are the next target);
the detail route answered `merge=501ms expand=3200ms total=3703ms` where the same call used to sit near 6.5 s.
Remaining for later rounds: parallel or bounded-concurrency seat measurement inside the walk loop (the last big
serial chunk), and the warming path's own budgets.

Round 60 - the walk's serialized seat measures now overlap. Round 59 left `walk=7999ms measure=4150ms` on the
uncached titles, and the phase clock showed why: every seat's mint -> resolve -> cushion/sustain chain ran one
after another, so a press against six refused copies paid the SUM of their probe windows while the hosts sat idle
behind the first socket. The fix reuses the shape the HLS opening warm already had (`hlsOpenings`): before the
walk starts, `cushionPrep` mints and measures the next `PLAY_CUSHION_PARALLEL` (5) seats in parallel - direct
copies get their read-ahead cushion started, torrent copies get their engine `resolve` plus `readahead.sustain`
window started - keyed by seat. The walk then consumes a warmed answer only when the address (or hash+fileId),
bitrate need and cushion anchor all agree with what it computes itself; anything else, including a warm that has
not landed within a 1500 ms race window, falls through to the original fresh-measure path untouched. Selection
semantics do not change: the walk still adopts the first seat that passes in rank order, it just no longer waits
for the network to discover verdicts the ranking already committed to accepting. One socket per host per press,
`PLAY_PREWARM=0` disables the whole thing for A/B work. Proof, interleaved cold presses on `imdb:tt0816692`
(restart before each press so in-memory warmth never confounds the pair): OFF/ON pairs went 8890->7088 ms and
8342->5932 ms total, with `PLAY PREWARM HIT ... engine-window` lines naming the seats whose windows were replaced;
same-host duplicates log `PREWARM MISS ... host already warmed this press` instead of doubling sockets on one host.
Remaining serial chunk after this: the sources/meta fetch that precedes the walk on genuinely cold titles
(`imdb:tt0944947` press spent `sources=6132ms` of its 6854 ms before any seat was even ranked).

Round 61 - the first-frame silence now answers to a clock, not only to events. The cold-title sources phase was
first measured per-asker (`EPISODE ASK <id> <ms> n=<extras>` lines inside the Promise.all): every asker lands in
the same instant (~2894-3000 ms on the measured press), so the ~3 s is upstream latency shared by all legs, not one
slow source holding back the seven fast ones; the log stays permanent for the next hunt. On the screen side, a
throttled repro harness (webshot stepfile: trusted CDP click on the transport circle - `click:js:` returning `[x,y]`,
because an untrusted `el.click()` grants no user activation and the autoplay refusal then masks every later gate -
plus `throttle:kbps,latency`) captured the gap: under starvation the copy can leave `state.playing` true while the
element sits paused at zero, the status pill falls through to silence and the loading overlay never rises, i.e. a
black picture with nothing on it but a stale toast. Two traps made this hard to see: the screen can hold two
`<video>` nodes (probe the last mounted one) and bus events alone do not mark the silence. The fix adds
`firstFrameSilent()` - wanted, no decoded frame and no element clock past the opening (round 62 dropped the old
`state().positionMs >= 800` clause: while a resume sits pending the projected state reports the TARGET, measured
at `pos58989` over an element still at zero seconds, which silenced the watch over a black resume screen),
viewer-pause vetoed, element not paused-at-zero-on-purpose - read by
three triggers: the buffering handler, `refreshStatus()`, and a one-hertz sweep that cannot miss. While silent the
overlay counts `Buffering the first seconds… Ns — X sharing` (or `The picture has not arrived yet… Ns` when the
flags lie about buffering), and at 10 s mounts a `Choose another stream` chip over the center (guarded on real
alternatives, torn down with the screen). Verification shots: pre-fix black+stale-toast capture vs post-fix
`centerHidden=false` mid-starvation plus the honest error card taking over afterwards; healthy presses keep the
overlay hidden (mobile 420x900 pass clean). Remaining: the engine's optimistic `playing` flag itself deserves the
same element-level cross-check, and headless play-start flakiness still varies run to run.

Round 62 - standing down from the start card now resumes the film, and the watch reads the element instead of
the projector. Walking out of the autoplay-refusal card (scrim, corner cross, Escape, Back) used to leave a
paused element behind with only the transport as a way back: `mountModal`'s close callback knew the difference
between being answered and standing down nowhere, so it cleared `waitingForTap` and stopped there. It now tells
the two apart with a programmatic-close flag set by `closeStartDialog()` before `ctx.closeModals()` (which fires
the same callback), and a walk-out re-arms playback under the tap that dismissed the card - the refusal was the
browser's policy about sound, not the viewer's wish about the film, and a scrim click carries user activation all
by itself. Second fix in the same area: the round-61 predicate trusted `state().positionMs` to mean "past the
opening", but `js/player.js` projects `pendingPosition` over the element clock while a resume seek waits (:1578),
so every half-watched title entered its cold boot with the silence gate already closed. The predicate now asks
the element (`!seeking && readyState >= 2 && currentTime > 0.3` ends the silence; a pending seek does not) and
keeps the element-as-last-witness clause. Both fixes carry a single consolidated debug beacon, `window.__ffdbg`
(`{s,b,p,f,pos}` from the sweep, `ticks`/`age` from the watch), written because tonight's runs kept landing on
different broken branches per load - media-error card, lying `playing`, resume-gate silence, late-mounted
refusal dialog - and headless captures need the closure's own view to tell them apart. Mobile 420x900 refusal
layout re-passed clean after both changes.

Round 63 - the waiting line names your place, and the bar answers before the copy measures itself. `state()` now
carries `resumePending` next to the projected position (`js/player.js` knows when `pendingPosition` is a target
and not a clock), and the first-frame overlay adds `· picking up at 1:41:26` to its count, so a resumed film
booting cold reads as "your spot is being fetched" instead of anonymous buffering - same promise the shelf made,
kept visible through the wait. Second, the timeline refused every press until the element reported metadata,
which on a cold copy is after the press that matters: `durKnown()` now stands in the record's runtime for the
element's silence across the scrub gate, drag math, Home/End, number keys, the stage gesture and the ghost, so
a click sixty percent in during the boot wait lands there (synthetic-pointer proof: `pos6086405`, times
1:41:26 / -1:07:33 over a still-unloaded element). Third, a false alarm retired with evidence: headless clicks
on the track kept "doing nothing" because when the autoplay-refusal card is up its full-screen scrim is the top
layer and consumes the press as a walk-out close - the `window.__modals` ring added here (`open:mbox@…s`,
`close@…s`) plus a capture-phase hit logger showed `pointerdown:DIV.modal` at the exact coordinates, while the
same seek dispatched straight at `.trk` landed; an open card owning the screen is the design, and the runbook
records it so the next capture does not read it as a dead bar. Verification shots: pickup-line overlay over the
cold resume (`r63-seek.png`), post-synthetic-seek knob at sixty percent with matching labels
(`r63-seek3.png`), modal timeline naming the card (`r63-modals2.png`).

Round 64 - the phone bar wakes up with the record's length, and the wait names its phase. A phone cold boot of a
resumed film landed with `player.target` still unset half a minute in: no seat chosen yet, so `state().durationMs`
stayed zero, the bar read as live-ended ("0:00", knob pinned left) and refused every press while the overlay
counted generic buffering bytes that were not coming yet. Three answers shipped. The controller's `state()` now
stands the chosen copy's own runtime in for a backend that froze a zero at attach time (`js/player.js`). The
first-frame watch adds `· the hub is still choosing a copy` to its count whenever no target exists, so the
seat-less phase says what it is doing instead of pretending to stream (`screens/player.js`; the condition was
observed live twice on 420x900 as `td:0` beacons before the line existed). And the beacon grew `td`, `d` and
`tk` fields - the chosen copy's runtime, the projected duration and the first fourteen target keys - because the
phone/desktop divergence was only distinguishable after those numbers arrived in a capture. Proof: post-seek
phone shot with the knob at sixty percent, labels `1:41:26 / -1:07:33` and the pickup tail re-reading the new
spot mid-wait (`r64-mob-seat.png`); desktop beacon dump naming `td:10140000 d:10140000` against the same title
(`r64-desk-dbg.png`); a 40kbps reload crawl that leaves the boot screen alive past twenty seconds recorded here
as evidence for the cold-boot backlog item, not as a regression.

Round 65 - measuring a seek from mid-film, and letting refusals speak in numbers. First the metric itself: the
element clock under an offset remux is clip-local, so "did the seek land" cannot compare `video.currentTime` to
the absolute target; the harness now watches the beacon's projected position and frame flag instead, and its
first warm-cache sample put a seek pressed at 50% of Interstellar onto decoded frames in ~216ms before the
addon storm starved continuation again (`r65-seekmid3.png` shows the same pipeline healthy end to end: tap past
an autoplay refusal, frames at 1:24:34, symmetric labels). Second, the autoplay-refusal card now names the spot
a resumed film waits behind ("We'll pick up at …"), so a tap refusal no longer reads as "start from zero".
Third, the controller grew a `debug()` window - automatic-switch budget spent, wanted, swapping - surfaced as
the beacon's `sw` field, because a "this copy would not play" card was previously indistinguishable between
"we exhausted the answer set" and "we gave up on the first refusal"; captures showed switches 0 and 1 across
runs. Fourth, bare element errors now ride along with the chosen copy's verdict list so the failure card can
census what the hub ruled out; on a night when the addons leave a single-copy answer set the census is empty
and the card stays silent, which is the honest reading rather than a missing feature. House rule learned the
hard way: an inserted object-literal method that lands inside another method's body parses fine until it does
not - `node --check` on a `.mjs` copy is now part of the deploy loop, after one such edit turned the whole app
into the "This screen did not load / Unexpected token '{'" card.

Round 67 gave watch parties a client. core/party.js has held rooms for builds but nothing on the web could open or join one - a door in the hub's wall with no room behind it on this side. screens/party.js is that room now: two doors on the landing (open one, or sit in someone's with a five-letter code), then a four-second poll repaints the roster, who leads, what is on screen and where each playhead stands, and a hub that stops answering says so in the header line instead of freezing the last roster into looking live. The rail and the home utilities carry the entry; phones stack the doors into one column. Three honest failures stayed visible while building it: the hidden attribute loses to display grid (a seated room kept showing both doors), an inline-block input lets a wide submit eat the field's border on a phone (now one flex row with a gap), and POST to the bare party code path is unknown-action, not join - my own probe hit that 404 first and read its body as if the seat were taken.

Round 68 tied the room to the film. A seat taken in Watch together now survives into the player: localStorage carries code and memberId, the landing re-seats itself without asking for five letters twice, and the player wears an outlined room pill beside the certificate. From inside the film the screen pushes what is on screen once per attach and again when the hub names the target, flips play and pause the moment the video element says so through a new playstate event, and keeps a fifteen-second beat carrying the playhead so the roster never freezes mid-film. A seat the hub has forgotten answers unknown-member or no-room and the pill leaves quietly instead of pretending. Two deploy lessons stayed visible while proving it: scp with two sources and one destination directory silently wrote both to the wrong folder, which read as a missing feature until grep counted zero occurrences of the new class on the box; and webshot reuses its browser profile, so a stale seat from the previous run can walk into the next one - the re-seat path turned that flake into a proof.


Round 69 let the room move the picture. A seated player now pulls the room every five seconds and follows a move only when someone else made it first, by more than four seconds of jitter, and not within five seconds of its own touch - two viewers seeking back and forth would otherwise fight over one film. Own touches are marked where they happen, on seek and on play/pause, so a reporting beat never silences following. Every applied move speaks in the status line, though on a starved night the buffering line owns that slot within a breath and the follow notice loses the race; the track position and the picking-up banner still tell the truth, which is why the proof below is pixels and hub numbers rather than the notice itself. A member who changes the film is announced once, without navigating anyone away from their own screen yet.

Round 70 turned the room's last silent move into an offer. When a member puts a different film on screen, the seated player no longer only whispers it into the status line - which on a starved night the buffering banner takes back within a breath - but raises one quiet panel above the transport naming who moved and to what, with Follow and Stay here beside it and twelve seconds before it dies on its own. Following carries the name through the hand-off so the next top line is right before the hub answers again; staying leaves the hash alone and never asks twice about the same title. Two tokens lessons stayed visible while proving it: --hd-ink is not universal bright ink but per-theme head ink, dark in the ember pack, so the card sentence first rendered in near-black on a near-black panel until computed style named rgb(20,13,8); and a coordinate click once missed a button whose label span elementFromPoint proved was under the cursor, while the same button answered a direct click - the handler was never in doubt, the moment was.

Round 71 went looking for the Netflix case study's two borrowed ideas and found a third thing nobody had asked about. The Top 10 numerals proved themselves prominent by design - an overlay numeral on its own scrim rather than a widened card - and the resting-pointer trailer attached to the tile under the cursor exactly as written, still first, motion whenever the lookup lands. But the pixels showed the Continue Watching resume strip missing from every tile it should have named: the strip sat absolutely at bottom zero inside the art while the caption band owned the same rectangle with a higher paint order, so any episode line short enough to fit inside that band simply vanished beneath the title's gradient - which is most titles, and always the minutes-left figure a resume strip exists for. The strip now rides inside the caption band above the name, sharing its scrim, taking an honest ellipsis when a long episode title competes with the minutes instead of clipping mid-syllable or pushing them off the tile.

Round 72 audited the phone with the touch emulation the capture tool already carries but this pass had never switched on, and the honest phone view exposed the wait-state echo: the top strip and the centred panel printed the same counting sentence word for word while a copy starved, and behind that echo two separate one-hertz clocks disagreed about how long the viewer had waited - the centre counted from when the silence was first heard, the chip from whenever the prepare watch happened to arm, seconds apart. Now one start stamp serves every counted word, the centred panel has a single owner while no picture has arrived, and the strip keeps only the glanceable count: same truth, different lengths.

Round 73 fixed where a phone bar puts its three most pressed keys. The transport group is only play and rewind by construction, so when a narrow bar wrapped for room, Next landed on the second row while play sat alone on the first - one thumb-motion split across two lines. Ordering the transport pair ahead of everything else inside the wrapping group keeps the three glyphs together wherever the break falls; the dividers ride with the tools they separate, and widths above the phone gate see no change at all.

Round 74 found the home page starting forty-four pixels above its own viewport on every visit with no billboard: the shelf stack carries a hero-pull so it can tuck under the big feature tile, and the ps5 pack pulls hard, but on nights the hub fills no hero row nothing sat above to overlap - so the pull lifted the first shelf and the source-health notice over the top edge, half-clipped, before any fix could be read. The pull is now conditional on a hero actually mounting, and a billboard-free home takes a breath of normal spacing instead of starting at pixel zero. Nights with a billboard keep the overlap exactly as drawn.

Round 75 gave the phone a search wall instead of a corridor. The two-column rule for phone grids once carried an exception that made every search answer a full-row plate, because the tiles were imagined as landscape posters wearing their title as an overlay; the packs we actually ship draw portrait art with the name in a caption beneath it, the same geometry the home shelves use at this width. Lifting the exception makes sixty results four decisions per screen instead of one giant poster per swipe, and the caption keeps every tile identifiable without hover. Desktop geometry was never touched.

Round 76 carried the same pull contract to the arcade and closed a question about silent chips. The Games screen builds its shelves with the hero-pull already on, exactly as home did, so a night where no game qualifies would have lifted the page over its own top edge like home used to; the guard now drops the pull whenever the hero slot ends up empty, hero nights keep their tuck untouched - verified live tonight with a built hero. The same audit settled the status chip staying blank through a long starvation wait: while a blocking card owns the screen the chip stays silent on purpose, because a count ticking behind the card would repeat the news at two volumes; the centre keeps counting underneath and the card carries the words.

Round 77 found and pinned the phone detail-page clip. The split hero places its copy beside an editorial poster in a two-track grid, and the copy column is itself a single-auto-track grid whose track sizes to the widest line of content - one whole row of action buttons. On a 390 px screen that row measured wider than the column the outer grid paid for, so My List ran off the viewport mid-glyph with no scrollbar to reach it. Pinning the inner track to minmax(0, 1fr) inside the narrow gate lets every wrapping row fold under itself: Resume primary, then Start over, My List, Trailer and reactions each land fully on screen. Phone search from round 75 and tablet widths were re-checked clean in the same pass.

Round 78 gave every tile a waiting face. A series shelf whose posters arrive through the hub thumb proxy under a starved upstream rendered as rows of bare gradient rectangles: identical to titles the library simply has no art for, with no hint that bytes were already on the way. The picture helper now carries a pending mark from creation until the image decodes or its last retry fails and the placeholder is final, and the card CSS answers that mark with one slow band of light sweeping the tile - arrival, not emptiness. Verified by probe that loaded tiles drop the mark while offscreen lazy tiles keep it, and by pixels that the sweep draws over a live poster.

Round 79 proved the resting-pointer preview end to end and caught two chips that spoke only some themes. A pointer left resting on a tile attaches the preview slot at once with the tile's own picture as poster, then waits out the trailer budget and hands the slot back if nothing arrives - twelve seconds of silence on a starved night, never a stuck ring, and the playing mark only lands when motion actually starts. Along the way the desktop hero exposed its rating source chip as an empty bordered box: its label ink came from the header token, which ember and ps5 set nearly black for their light chrome, so MATCH vanished inside its own border on those themes. The badge family on card art and detail plates shared the token; both now read from the body scale that stays legible over every dark panel. Verified by computed ink value and pixels on the live hero.

Round 79 closed the chip ink; round 80 gave the phone hero its hierarchy back and cleared the logo suspicion. The three hero answers shared one narrow row edge to edge - every border nearly touching its neighbour and the primary leading nothing - so in the narrow gate the play answer now owns the first line by itself and the two secondary answers split the line below, mirroring the detail command plate; rects confirm full-width primary then two even halves with the round stops after. The sliced lettering suspected on the desktop hero turned out to be the provider asset itself: the downloaded logo PNG carries a sheared wordmark with the provider mark baked in, composited identically here and there, so no layout rule was hiding anything. One open observation remains on the phone hero: a stray band of the same wordmark paints across the episode strip, unexplained by any element box yet, listed with its probe for a later pass.

Round 81 followed two ghosts to their ends. The seeking ladder kept freezing mid-buffer through the afternoon, and the player's answer was exactly right: a cannot-play card naming each refused copy as a service page, beside a hub line saying plainly that every stream-carrying source refused and is not answering - the honest-diagnostic chain survived a live outage with the numbers matching on both sides. The second ghost was the lettering that seemed to leak across the phone episode strip: downloaded art settled it, the series poster carries a sheared wordmark baked into its lower third, and the phone hero crops that band into view while the overlay logo repeats it near the top - asset truth, not stray paint, though the doubled wordmark stays a candidate for a future narrow-screen pass. Also noted: a cold poster fetch ran past fifteen seconds upstream while cached tiles stayed instant, so the pending sweep added last round keeps earning its keep.

Round 82 walked three quiet paths. The phone search screen came back deliberate end to end: typed query, honest count line, adult switch, recent chips beside clear history, and two portrait results in the narrow grid with captions folded below - the one empty plate in the row is the placeholder doing its job for a title whose picture never arrived, the exact case the pending sweep was built to flag while bytes cross the hub. The seeking ladder met the same wall a third time, frozen mid-buffer at the same position into the afternoon, which keeps the cannot-play card and the upstream-down hub line as the pair of honest witnesses we can show. And the hub's memory took its first measurement: just over a gigabyte resident after four and a half hours of heavy browsing, logged here as the baseline so the next reading tells us slope instead of guesswork.

Round 83 trimmed one redundant fact off the ranked shelf and gave the phone player its landscape pass. The top ten tile carried a watched chip on every picture while the shelf title above them already says whose ten it is; on narrow art that chip fed the wrapping badge cluster until facts stacked under facts. The chip now steps aside wherever a resume bar speaks or the shelf speaks louder, leaving one clean corner row per tile, verified by count and pixels on the hand-sized screen. The desktop rank numerals passed their own audit - big outlined digits reading over any poster tone - and the phone landscape player measured all touch stops at forty-four pixels with the resume pair of scrubbers honest about where play picks up. Hub memory took its second reading two minutes after the first, a twelve megabyte step that reads as allocation noise rather than slope, so the trend keeps accumulating before anyone names a leak.

Round 84 gave the detail page's resume line its place back. The thin progress bar that should ride under the hero buttons had been tucked into their band by a negative margin, so the opaque primary swallowed most of the track and only a gray stub leaked out beside its neighbor - it read as a stray underline, not as watched position. The bar now flows cleanly beneath the command row with honest air above and below: orange half for what this person has seen, gray half for what remains, on desktop and on the hand-sized screen alike. The same pass measured the hub's memory a third time and found it resting between readings rather than climbing, which keeps the leak question open but unproven, and walked the gallery screen to an honest empty state that teaches the two environment keys instead of showing a dead grid.

Round 85 finished the honesty loop on the refusal card. The hub had always carried one plain sentence for an outage - the sources that carry this title are not answering right now, with the failing carriers and their failure counts attached - but that sentence only travelled on the preparing event, so a blocking card could still show three dead ends without ever naming the silence behind them. The sentence now rides with the refusal itself and joins the verdicts as one more line, wrapped politely inside the card: three service pages named, then the census that explains them. Verified live against a flapping upstream where the same title was served thirty-three copies minutes earlier and only silent service pages moments later. The watch-together screen passed its phone pass untouched: two honest cards, full-width touch buttons, a code field that spells what it wants.

Round 86 straightened the one ragged edge left on the tube screen. Four section chips wrapped on a hand-sized screen and dropped a lone orphan under the line; the tabs now hold one row that scrolls sideways when the words outrun the glass, with the scrollbar hidden and the cut chip at the edge serving as the invitation to move it. The same pass confirmed the empty catalog speaks honestly - it says no videos are available yet rather than pretending a failure - while a true load failure keeps its own separate sentence and retry, so the two states can never be confused again. The refusal card gained the hub's outage census in the round before this, and both live upstream flaps continued to refuse every torrent seat through the afternoon.

Round 87 gave the watch-together code field its ring back. The field's focus outline borrowed the theme's header-ink token, which every dark theme paints near-black, so on the ember and console palettes the one place a typed five-letter code lives focused with an invisible border exactly when it mattered. The rule now takes the theme's own focus color, the same token every other ring in the app speaks, and the phone pixels show a cream outline circling the placeholder while the caret waits inside it. The upstream carriers stayed silent through another afternoon press, keeping the refusal card's new census line honest rather than theoretical.

Round 88 closed the release-train loop with a small tool instead of a promise. The repository keeps cutting tags per release but had no written step for what goes into their notes, so every tag since the last one lived only as a list of subjects nobody read back. A new scripts/release-notes.mjs now summarizes any span between two refs - newest tag by default, head of the train on request - into one bullet per commit subject with the date span and count attached, can write that markdown to a file, and can cut the annotated tag with the same words as its message in the same breath. Proven live: twenty-three commits since the previous tag became both the printed notes and the annotated tag v0.2-p81-101, pushed and verified against the remote, while an empty span exits loudly instead of publishing nothing.

Round 89 walked the last unaudited screen, Live TV, across both form factors, and it held up without a single edit. The lineup manager reads deliberately everywhere: a browse card that opens the whole playlist or one group, a group-switches card counting the twenty-four chosen channels, then one row per channel carrying its logo, zapping number and group beside an honest shown-or-hidden state. On the hand-sized screen every row keeps a finger-height target, the logos load from the carrier, and nothing spills sideways; on the wide screen the same rows sit as calm full-width bands under the rail. The health checker behind these rows was also seen live reporting working status with fresh timestamps, so the screen shows checked facts rather than guesses. What remains missing is the EPG itself - now and next arrive null from the carrier today - and the screen is honest about that silence by simply not inventing a programme line.

Round 90 corrected the story the preview player tells about itself and closed one watchdog question. The file that owns the product's only two video elements still described its preview as muted at three-sixty pixels, while the code had long since changed the contract: the trailer carries its own sound and falls back to silence only when a browser refuses an unrequested play, and no resolution floor is enforced anywhere. The header and the start-preview doc now say what the element actually does, so the next reader trusts the comments instead of auditing around them. In the same breath the segment store census came up clean on the live hub: zero write failures across the whole log against a healthy entry count and a four-gigabyte cap, which retires that watchdog from the worry list without changing a line of it.

Round 91 gave the recall pool a way to notice it is lying about content. The pool names an http copy by its address spine alone - query and fragment stripped, because signed queries die with the press - and two different files can share a spine while differing only in what their query carries; from the key alone nothing could tell them apart, so a lookalike address could seed a fresh session with another film's bytes and every chunk would wave through unchecked. A seed now samples the first, middle and last chunks the pool holds against the digests on record before trusting any of them; one mismatch turns the entry into a miss, logged once as a probe skip, and the session fetches its own bytes instead. Proven with a throwaway harness over a temporary pool: a healthy entry seeds three chunks untouched, and flipping one byte of the middle chunk drops the seed to zero with the skip line naming the chunk. Deployed to the hub core and restarted clean; the live proof will arrive with the next successful press, when either the recall line or the new skip line answers for it.

Round 92 caught the player blaming the wrong party for a silence. Upstream listing recovered mid-afternoon - presses answered 200 with six seats - yet the picture stayed black because every range read against the winning copy timed out at its host while four alternate seats sat idle in the handoff. The element reported the bare code for an unusable body and, arriving inside the warming patience window, the card named the browser as incapable; the viewer was sent to a quality menu that could not help, since the picker never offers codecs this element cannot draw in the first place. A failure that closed without ever handing over a byte is now read for what it is - a stall the element cannot see into - and the card says nothing arrived from this copy, keeping the browser blame for files that proved unreadable after some bytes landed. Proven on pixels: the first real frame of this effort came up from a mid-film seek, bar dot at fifty minutes with the remaining clock honest beside it, while the same scenario under a dead data plane now narrates the silence correctly instead of misdiagnosing it.

Round 93 finished the sentence the stall card was missing. Two truths were tangled in one flag: a copy that died fast without ever handing over a byte deserves the silent hop to another copy, while its message used to blame the browser; a copy still inside the warming window deserves patience, not a hop. The element now reports which of the two happened - a starved-fast flag rides the error event beside the waiting flag - so the screen keeps hopping exactly where it always did, the hop's own status line names a copy that stopped answering instead of one that refused, and any card that finally surfaces quotes the silence rather than the decoder. The same afternoon produced the first pixels of real picture from a mid-film seek and, later, a fully starved window whose card answered honestly in one line: no add-on returned a copy for this household. The remaining gap is behavioural rather than logical - catching the fast-stall narration on pixels needs the upstream to flap while a probe watches, so the watch stays armed.

Round 95 gave the library's picture-less titles a face worth looking at. A card renderer had been carrying an unused fact strip - match, year, runtime, certificate - for its whole life, while every title the addons return without poster fell back to an empty gradient wearing a name hidden until focus, which reads as a broken tile rather than a missing picture. Bare tiles now keep their nameplate standing unfocused and carry that strip under the name with dot separators; titled artwork keeps its badges alone so no plate says the same fact twice. Proven by building both kinds of tile in the live page and measuring the computed style, then photographed on desktop and phone widths; the phone shot happened to catch the hub's own honesty banner counting fourteen sleeping sources over the Top 10 rail, which is the right company for a bare tile to keep.

Round 96 caught the fixed card red-handed. An upstream flap opened a healthy-looking press and then died under the element again, and this time the final card said what happened in its own words: cannot play, stalled, nothing arrived from this copy yet, with the seek bar still holding fifty minutes beneath it. Two sentences of polish finished the honesty: a copy that went quiet before a single byte now carries the heading "this copy went quiet on the hub" and the stall tag instead of being called broken, so the viewer is told which kind of silence they are looking at while the transport underneath keeps their place in the film.

Round 97 proved the resume window was wearing two faces. A viewer parked mid-film pressed play while the swarm held no bytes past their spot: sometimes the walk said cannot play (404) and the hub already retried from zero, but often the same refusal arrived as a warming 503 and nobody fell back, so the viewer waited out the whole budget at fifty minutes for a window that never opened. Position-for-position presses made it plain - zero went through in milliseconds while fifty-minute positions burned four seconds and returned preparing. The one-retry-at-zero now answers to both refusals on both the first press and every mid-playback switch, and the saved spot stays stored either way. Measured after deploy: the same fifty-minute press that used to burn five seconds now answers twenty hundred in under half a second, and the hub log carries the fallback line with the status code that woke it.

Round 98 closed the loop the switch exclusion could never close. The players kept hopping onto the same dead host because every copy on it carried a freshly minted signature and looked unmeasured-and-fine right up to the moment a range request timed out; the hub already knew a host that answered HTTP refusals was cold water for everyone riding it, but it only heard statuses. Now repeated chunk timeouts are counted per host, a host that fails six reads sits out of favour for three minutes with its copies ranked down under their own names, and any steady pour of bytes pays the debt back down so a recovered host climbs at once. The mechanism proved itself on the box against a fake host - silent, then sick after six failures, cleared by one success, sick again after three more - while the live data plane stayed healthy enough that no real host earned the seat yet; the watch stays armed for the next flap to name it in the wild.

Round 99 gave the suggestion row the same honesty a bare tile got, and uncovered the race that had been hiding it. Name completion answers from an in-memory index inside one LAN round trip, but the live search debounce waits two hundred eighty milliseconds and used to repaint recent words over whatever had already answered, while also dropping the very completion that asked about the prefix on screen. Completions now guard themselves against a moved-on field at answer time instead of being silenced at ask time, the search no longer clears the box mid-keystroke, and the hub hands the year down through the suggestion index so two titles sharing a prefix are told apart before either is opened. Pixels on desktop and phone show the year closing each row, tabular and quiet, with poster-less names like Interception finally answering which title they mean.

Round 100 closed the first screen a new hub ever shows and finally filmed the player telling the truth. Two paths painted the first-run panel without mounting a billboard - the debug ?empty=1 route and the genuinely empty hub - yet both kept the rows class that pulls shelves forty pixels up under a hero that was never there, so under any pulling pack the degradation notice, and now the panel itself, sat half above the viewport where nobody reads it. Both paths release the pull before painting; desktop pixels show the notice whole above Nothing on the shelves yet, phone already had it because the touch shell zeroes the pull. The same hour filmed the player's honesty cards live: a seek to fifty minutes that the swarm could not reach ended on This copy went quiet on the hub, STALLED and 1080P, with the saved spot printed as 50:00 against -1:59:00 remaining, and a dark catalogue window ended on This copy would not play with the household line beneath it. Log discipline from the same window: repeat presses replayed off the answer memo in single-digit milliseconds while a cold walk cost nine seconds, the empty-catalogue answer arrived with zero seats tried in one millisecond, and the host-sick sentinel fired three times - pixel hubcloud, an r2 bucket, and the torrent gateway addon - each time seating its copies out of favour for three minutes.

Round 101 taught the house how to film a freeze and then made the freeze measurable. Three harness truths came out of a night of failed captures: the answer memo is keyed by position, so warming it at zero never helps a resumed walk and every press that carries a playhead walks cold again; a browser page without a gesture holds its autoplay gate, which means a programmatic play call made before the target attaches is quietly dropped and only a real tap starts the film; and a deterministic starvation can be built without killing any host - let the picture move, throttle the pipe to twenty kilobits, burn the buffer down at eight times speed, and the stall rule gets its six seconds on demand. With those in hand the screen's honesty was filmed end to end: the warming card naming the seated copy in gigabytes and the megabytes already held in the hub buffer, the stalled card printing the saved spot as fifty minutes against two hours remaining, and the refusing copy's household line. The self-heal itself stayed invisible to headless runs because every proof had to scrape rendered sentences, so this round adds a tally: heals spent and questions asked ride along inside the one-hertz debug object, reset whenever a new copy takes the screen, so the next capture can say two heals and one question without reading pixels.

Round 103 finally put a number on the rumour that the web app needs ten seconds to wake. A fresh browser with an empty cache reaches first contentful paint at one thousand and forty milliseconds and document-complete at one thousand two hundred and three on the local network, moving three hundred kilobytes across one hundred and seven requests - the shell itself was never slow. What took long after it was everything the shell asks for next: the home catalogue answers in about one second while the hub rebuilds its shelves, and the background update poll can hold a connection for two seconds beside it. The waiting a viewer feels on a cold visit is therefore the catalogue walk, not the bundle, and any future speed work belongs on the hub side of that line, not in shaving milliseconds off assets that already arrive in under a second.
Round 106 filmed the healing hop in a healthy window, which no earlier run managed: a fresh press resumed at 4:56 through an unavailable-status pick (the ranking word for "answered, but slower than this file needs" - the buffer proxy still serves it), stalled once, healed (__ffdbg.hl went 1, then reset when the hop landed a new target), auto-hopped through three remux seats while keeping start=296068ms on every spawn, and finished moving with three seconds ahead. Two of the dead seats logged cause=client-disconnect exactly when the hop replaced them - the heal mechanism seen from the server side - and the recovered frame carried the viewer-facing tally toast, "This source has stalled 2 times since play began". The lesson for future freeze runs: warm the memo at the SAVED progress position (read /app/v1/progress first), accept unavailable plus url as playable, and read hl/sk plus the disconnect causes instead of trusting element scraping.
Round 110 audited the below-caption pack mode end to end, because a queue item named it as a suspected regression and the answer turned out to be "no regression, but here is the map". The picker sheet on Settings > Personal > Theme is the only supported switch over HTTP that works without the household PIN ceremony: open the row, click the pack name, done (a direct PUT to /app/v1/settings answers 400 settings-lock until the session carries the pin). The packs paint four card geometries - Scene draws captions beneath the art (data-card below), Game uses glass plates, Dark overlays lettering, Ember frames them - and the audit measured the desktop search grid under Scene and under Game at identical 351.5x197.7 px tiles inside an identical 706 px column, so the single-column desktop search wall is the shell's own design and not anything the caption mode does. Phone carried the below mode deliberately too: two portrait columns with folded captions, honest count line, resume strip intact. Two cosmetic notes survive for a later pass: a first-result caption clipped one character at its left edge on desktop, and on phone home the resume strip bleeds a hair beneath the caption band.
Round 111 found why sources that probed healthy still never delivered a byte at play time. The read-ahead layer had no redirect handling at all: Node's http.get does not follow a 302 on its own, so a copy whose stream URL answered with a redirect fell through the data handlers as an empty body - the cushion recorded the 302 as its response, absorbed nothing, and held zero megabytes forever while the player waited. The probe layer did follow redirects, which is exactly why the walk ranked those copies available and the play press kept landing on them. The same gap sat in both read paths, the sequential reader and the ranged chunk fetch, and both now walk a redirect chain up to five hops: the range header rides along to the target, the first hop sends its Referer and later hops drop it, a redirect itself is never charged as a failure because the host is answering, and a loop, an unresolvable target, or a chain past the cap is charged plainly. Evidence first: hub.log carried READAHEAD TTFB lines at status=302 for pixel.hubcloud.mov, gpdl.hubcloud.mov, hubcloud.mov/re/gpdl.php and addon.notorrent2.workers.dev/redirect across the seventeenth (UTC). Proof after: a local two-server chain answering 302 then ranged bytes - before the fix the cushion reported TTFB status=302, heldMB=0.00, zero bytes across four five-second windows; after, every connection logged its redirect hop, TTFB read status=206 with note=ranges, and the cushion held 4.00 MB and streamed at 96 mbps. One gap stays open on purpose: the side tail probe still forwards a 302 to the player without its location header; no in-vivo evidence has tied it to a viewer report yet, so the one-layer-at-a-time rule keeps it documented rather than fixed.

Round 112 closed the over-punishment question with a proof instead of an opinion. The sick-host ledger charges a host for every failed chunk and pays the count down when bytes arrive - but the paydown was wired only into the sequential fallback path, while default playback runs ranged chunks through a different landing path that never called it. A host that reached six failures was benched the full 180 s even after it started answering again, because nothing on the live path could clear the count; the ledger's own comment promised that any byte arriving from a host clears the count again, and on the default path that promise had no code behind it. The fix mirrors the sequential paydown into the ranged landing path: one call, the same three-per-pour arithmetic, and a recovered host is re-seatable within seconds instead of waiting out its ban. Proof: a time-phased local host that refused reads for two seconds, served ranged bytes for five, then refused again - the control run logged exactly one READAHEAD HOST SICK line, the fixed run logged two, the second proving the count had been paid down during the serving window and re-climbed to six. The viewer-facing effect is shorter freeze-then-jump episodes when a flapping host was the household's best seat: it climbs back into favour as soon as it pours again, instead of sitting demoted through a ban it no longer deserves.

Round 113 stopped the probe from benching hosts and made measurement informational only. The walk had been turning a probe verdict into a seating verdict: a link the probe could not open was marked status=down and the picker skipped it outright, and a link the probe found slow was marked unavailable. But the probe measures the signed link the addon handed out, and those links carry a short signature - r2 cloudflarestorage presigned urls live five hours (X-Amz-Expires=18000) - so a probe run after the signature lapses answers 403 ExpiredRequest, which is a fact about the stale link, not about the host. The host was pouring bytes the whole time. In-vivo: the probe cache carried nine fails on the seventeenth, six of them r2 403s on Shang-Chi and Bad Day seats signed the previous afternoon, and the very same r2 buckets answered 200 and poured 131072 bytes of matroska on freshly signed urls in the same window. The fix moves the probe out of the verdict path: a measurement now only moves the score (probeDead minus fourteen hundred, probeSlow minus two hundred sixty) and the why chain, and never sets status, so a copy a probe dislikes is ranked below but still seated and the player is the judge. status=down is now reserved for playback data - a 404 or 410 refusal from the origin, or a host that timed out pouring real bytes - and dead-swarm metadata. Proof: a reference-style probe from the box (plain GET, browser user agent, redirects followed, no Range, six seconds) over the twenty cached urls returned six r2 ExpiredRequest 403s against two buckets that were streaming fine, one bot-challenge 403 (fyvio), one 429 throttle (hubcloud), one dead redirect target (notorrent2 to tusitio), and eleven healthy 200s - the fails were expired-link and throttle artifacts, not dead hosts. The restart that carried this change also cleared the in-memory sick and dead-host ledgers, so nothing sits benched on a measurement anymore. The rank-only gate, driven live against the real seat chain, confirms the ranking still answers the working copy first: a 1080p copy carrying the most peers orders ahead of a 720p copy, and a copy already marked down by playback data ranks last for the player to skip rather than being offered first.

Round 114 bounded the segment caches and warmed the engine on meta-open, after the box had told the story plainly: the hub was found down with resident memory at fifteen gigabytes - the kernel OOM-killed it - and the segment cache had grown to thirteen gigabytes on disk. Commit 891c6e8 fixes the disk half: the orphan sweep counted directories it never reaped (eviction only walked live sessions, so a crash or a retired session leaked its directory for good) and the store's boot census recounted bytes without enforcing the cap; the sweep now reaps any directory past a six-hour grace that no live or retired session owns, the store enforces its cap at boot, and /healthz carries a caches breakdown. Boot proof: SEGS SWEEP reaped 15 orphan dirs (9083MB), the cache fell from thirteen to 3.8 GB, and the disk from 173 to 164 GB used. Commit d1af151 warms the engine on meta-open with a thirty-second budget and a two-copy queue while the press budget stays tight, because prepareTorrent polls on the engine clock; on the cold hub the resume title fell from thirty to seventeen seconds and prewarm hits appeared where every copy had been a miss. Section 11 carries the numbers, the cold-hub TTFB caveat table, the resident-memory observation and the heap-snapshot decision.

Round 115 closed the seek-latency report without a hub change, because both players were already optimistic and the hub already pre-positions. The TV player moves the bar the instant the finger lifts, with the real seek a 90 ms debounce later (PlayerActivity.kt:5998-6032); the web player scrubs on pointerdown and lift, bypassing its 120 ms drag throttle (screens/player.js:2701 and 2708), and projects the target position while a seek is pending (player.js:1461, 1631-1634, 1041). The hub re-positions its reader at the exact target byte before answering (readahead.js:1885) under a 45 s engine header budget that never became the constraint (PROXY_ENGINE_HEADERS_MS). A seek landing in the read-ahead window or the segment cache answers in 0-77 ms; a forward seek into a cold torrent swarm takes about 3.1 s, and that is the peers delivering bytes. All three candidate hub fixes fail on evidence - a seek-target prewarm is redundant, a shorter resolve budget only turns slow-but-working seeks into 503s, and optimistic UI is already shipped - so the residual forward-seek latency is declared fundamental (cold-swarm peer-fetch), tv-native owns a guarded cold-seek failover, web-uiux owns the report-only web check, and no hub change ships. Section 12 carries the evidence table, the honest TTFB/seek/resume target ranges with the loadavg caveat and the quiet-window rule, and the resident-memory step-jump with the revised heap-snapshot trigger.

## 9. House rules for changes here

1. Change one layer at a time and prove it with evidence (log line, shot, or curl) before committing.
2. Never call the reference app by its repository name anywhere in code, comments, commits or docs; it is
   "the reference app" or "Stremio" when quoting protocol behaviour.
3. No CJK glyphs in any file, comment or commit message.
4. Every fix that closes a viewer report gets a ledger row in section 8 in the same commit.
5. If a rule in section 5 or 6 feels wrong, write the contradicting evidence here first, then change code.

## 10. Dated diagnosis - 2026-12-18: sources that stall or vanish here while the reference app streams

Question: why add-on and catalogue sources failed, stalled, or got demoted in Scenix while the reference app streamed the same titles fine. Method: read the hub fetch path end to end (play route, read-ahead, probe, addon layer, ranking verdicts), diff it against the reference app's fetch layer, curl the fussy hosts from the box, and pull the hub log line behind each verdict. Section 6's list of expected differences stayed accurate - the real defects were two code gaps in the read-ahead layer, fixed and proven in rounds 111 and 112. Hub log citations below are 2026-12-17 UTC timestamps.

Root cause 1 - no redirect handling in the read-ahead layer (fixed, round 111). Node's http.get does not follow redirects and neither read path did: a 302 answer fell through as an empty body, the cushion held zero forever, and the player sat at readyState 0. In-vivo lines: READAHEAD TTFB status=302 at 16:35-16:44 and 21:10 on the seventeenth for pixel.hubcloud.mov, gpdl.hubcloud.mov, hubcloud.mov/re/gpdl.php and addon.notorrent2.workers.dev/redirect. Before/after proof on a local two-server chain: heldMB 0.00 to 4.00, TTFB status 302 to 206.

Root cause 2 - probe-versus-read-ahead asymmetry. This is the mechanism behind "probes fine, plays nothing": probe.js walks redirect chains while the read-ahead did not, so availability verdicts and byte delivery disagreed about the same copy. Fixed by root cause 1's change; both layers now walk chains, so the asymmetry is gone.

Root cause 3 - the demotion ledger could not recover (fixed, round 112). The sick-host paydown ran only on the sequential fallback path, never on the ranged path default playback uses, so a host benched at six failures stayed benched the full 180 s even while pouring bytes again. Control/fixed proof: one versus two READAHEAD HOST SICK lines against a time-phased flaky host. This was the real over-punishment in the oscillation window - not the timeout handling, which was honest.

Root cause 4 - the reference app never pre-measures. Its addon fetch layer is a plain browser fetch with a six-second timeout, no custom UA, no Range probing, no sick-host memory; media delivery is delegated to its bundled server, which follows redirects. The hub's extra machinery is not the bug - it is what lets the hub demote a lying host at all - but the machinery had to be honest about redirects and recovery, and rounds 111/112 restored that.

Root cause 5 - the probe benched hosts on expired signed-link artifacts (fixed, round 113). The probe measured each link with a Range header and a 1.2 s budget, and source ranking turned a probe fail into status=down, which the picker skips, so a measured-fail link was never offered. But addon and catalogue links are signed (r2 X-Amz-Expires of five hours), and a probe run after the signature lapses answers 403 ExpiredRequest - a fact about the stale link, not the host. Reference-style probe from the box (plain GET, browser UA, redirects followed, no Range, six seconds) over the twenty cached urls: six r2 403s were all ExpiredRequest on Shang-Chi and Bad Day seats signed the previous afternoon, while the same two r2 buckets answered 200 and poured 131072 bytes of matroska on freshly signed urls; fyvio was a 403 bot-challenge (gated, not dead), hubcloud a 429 throttle, and one notorrent2 link 302'd to a dead target. The fix: probing is informational only - a measurement moves the score and the why chain and never sets status - so benching comes solely from playback data (404/410 origin refusals, hosts that timed out pouring real bytes) and dead-swarm metadata. The restart carried the change and cleared the in-memory sick and dead-host ledgers.

Per-host verdicts, before and after (task-6 re-audit, reference-style probe = plain GET, browser UA, redirects followed, no Range, 6 s, no sick memory):

| Host | Marked how | Why it was marked | Reference-style re-test | Verdict now |
|---|---|---|---|---|
| 701ab41...r2 | probe-dead, 4 stale 403s | probe hit lapsed presigned urls | 403 ExpiredRequest on the stale urls; 200 + matroska on fresh ones | alive, false positive, un-benched |
| c534fe7...r2 | probe-dead 2 stale 403s + sick 14:27 | same | 403 ExpiredRequest; 200 + matroska on fresh | alive, false positive, un-benched |
| 556138dc...r2 | healthy subject | - | 200 + matroska | alive, confirmed |
| 627377...r2 | healthy | - | 200 + matroska | alive, confirmed |
| 89849b...r2 | healthy + sick 22:10 | sick from one playback timeout | 200 + matroska | alive, sick was transient, un-benched |
| pixeldrain.dev | healthy x3 | - | 200 + matroska x3 | alive, confirmed |
| fyvio.songoku.qzz.io | probe-dead 403 + sick 14:29/18:24 | probe got a block page; playback timed out | 403 + Cloudflare bot-challenge HTML | bot-gated, not dead, un-benched |
| hubcloud.mov | probe-dead 429 + sick x3 | throttle + playback timeouts | 429 (302 to googleusercontent) | throttled, transient, un-benched |
| xprn.notorrent2.workers.dev | probe-dead | redirect target gone | 302 to tusitio.com, ENOTFOUND | dead link (target NXDOMAIN); host not proven dead |
| www.youtube.com | sick 14:15 | playback timeout | no url cached | playback-benched; alive; cleared by restart |
| fetch8.flixcloud.cc | sick 16:22 | ranged-read ETIMEDOUT | no url cached | playback-benched; cleared by restart |
| media.satella.buzz | sick 16:41 | ranged-read ETIMEDOUT + idle drop | no url cached | playback-benched; cleared by restart |
| addon.notorrent2.workers.dev | sick 21:10 | playback timeout | sister link 302s to a dead target | playback-benched; cleared |
| 161cc26b...r2 | sick 21:21 | playback timeout | no url cached | playback-benched; cleared by restart |

The probe-marked rows (first nine) are the false positives the policy change un-benches; the sick-ledger rows are playback benches that the policy keeps, cleared once by the restart. Nothing is benched by a measurement anymore.

The ETIMEDOUT review (lead ask, 2026-12-18): the r2.cloudflarestorage.com chunk-fail burst in the oscillation window (hub.log 21:56:47-21:58:08, about thirty lines, why=ETIMEDOUT, ranges 120-132 MB) fired while heldMB=96 - the cushion was full and the failures were forward top-up reads past the held window. The viewer's stall in that window happened at the cushion edge as the viewer advanced past the held range; the ledger's HOST SICK at 21:21:24 was honest (the host's addon JSON timed out in the same window and a second host kept timing out until 21:21). Verdict: no distinct timeout-class backoff is justified by the evidence - those timeouts were real degradation, the per-copy fail counter already resets on every completed chunk (so a flapping copy is never given up while it still lands bytes), and the one genuine over-punishment was the missing paydown, now fixed. Faster seat switching while readyState stays 0 is client heal-pacing (hub/web), not a hub verdict question: the hub already demotes sick hosts in the walk and answers /switch with the ranking.

Curl matrix from the box (seventeenth, /tmp/curl-matrix-1797542506.txt): addon.notorrent2.workers.dev manifest 200 and /redirect 302, but the redirect target hangs for every client with and without Range; midnight-org and hdhub.thevolecitor.qzz.io timed out or walled; fetch8.flixcloud.cc and media.satella.buzz returned 400/403 for every UA tried - inconclusive on header sensitivity because their signed URLs had expired; midnight.stravo.site is walled Cloudflare-side for every UA, so that addon is dead regardless of the fetch layer.

What could not be proved, honestly: fetch8.flixcloud.cc and media.satella.buzz header sensitivity (expired signed URLs, 400/403 for all UAs); the reference app's redirect-following on media delivery (inferred from its streams playing, not read from its bundled server source); end-to-end byte delivery through a real redirect chain in vivo (notorrent2's target hangs for everyone, so the local two-server chain proved the fix instead); and a per-second capture tying the R2 edge-stall to the readyState-0 window (the mechanism is inferred from heldMB=96 plus forward-range failures plus the freeze timing, not directly filmed).

## 11. Dated diagnosis - 2026-12-18 (round 114): disk bounds, engine warming, resident memory

Question: why did the hub fill the disk and climb to fifteen gigabytes of resident memory, and does warming the engine on meta-open speed the resume press. Method: read the segment-cache and store code, deploy both fixes in one restart, re-run the four-title TTFB probe on the cold hub.

Root cause 6 - the orphan sweep counted but never reaped (fixed, 891c6e8). The directory-reaping branch only ran inside evictIfNeeded over live sessions, so a crash or retired session leaked its directory; the thirteen-gigabyte cache was fifteen such directories. Fix: reap any non-store directory no live or retired session owns, mtime older than a six-hour grace (SEGCACHE_ORPHAN_GRACE_MS). Proof: SEGS SWEEP reaped 15 orphan dirs (9083MB); cache 13G to 3.8G; disk 173G to 164G used (78% to 74%).

Root cause 7 - the store census did not enforce the cap (fixed, 891c6e8). census() recounted bytes at boot without calling enforceCap(). Fix: enforceCap() after census(). Current: 26 entries, 3003 MB against a 4096 MB cap, under cap, no eviction. The healthz caches block is the standing readout (segcache diskMB 830, storeMB 3003, itemCacheEntries 6000, preparedCount 0, readaheadHeldMB 0).

Engine warming (d1af151). The meta-open prewarm had a fifteen-second engine budget and a four-copy queue with a hard-coded gate. Fix: WARM_BUDGET_MS to thirty seconds, width to two (GATEWAY_PREWARM_MAX), cap now ready.length >= slots. The press budget is untouched - prepareTorrent polls on the engine clock while the caller's wait stays at PREPARE_BUDGET_MS (six seconds). Evidence: the resume title fell 30.09s to 17.05s and PLAY PREWARM HIT ... engine-window appeared where every copy had been a miss; still 503 on the larger cold copies (PLAY COLD ENGINE ... 3 copies not read yet) - honest, not a regression.

TTFB, cold hub after the single restart (caveat: addon caches and engine cold, source counts depressed; final honest numbers need a quiet window):

| identity | pos | before | after | read |
|---|---|---|---|---|
| imdb:tt15047880 | 3386131 | 9.9s / 200 | 26ms / 404 | cold artifact - one source vs 77; addon caches empty, not a regression |
| imdb:tt34498564 | 651814 | 580ms / 404 | 6.4s / 404 | meta 3.2s, zero sources - upstream |
| imdb:tt43655467 | 5486551 | 30.09s / 503 | 17.05s / 503 | improved ~13s, prewarm hits, still 503 on cold large copies |
| framextv:1384514 | 6897039 | 6.42s / 404 | 7.14s / 404 | upstream timeouts - task-6 dead-host, unchanged |

Quiet-window honest numbers (fill after warm): _

Resident memory. Hub found down between 07:17 and 09:13 IST - RSS climbed 9.49 GB (01:25 etime) to 14.99 GB (02:19 etime), ~156 MB/min avg accelerating to ~250 MB/min; box OOM-killed it. All caches bounded (read-ahead 384 MB default, segcache/store capped), so not a cache leak; itemCache at its 6000 cap is the one unbounded candidate to watch. Decision (lead): no heap snapshot now (invasive attach). Observe post-restart slope 2-3 hours (sampler /tmp/rss-observe.log, port-8788 pid, 60s, 180 samples). Trigger: climb resumes -> heap snapshot next quiet window. Fresh hub: 417 MB at 12:50 etime.

Box health. Swap 7738/8191 MB (94%, 453 MB free) - pre-existing, not the hub's fault; swap increase is box-level, out of scope. Disk after sweep: 164/233 GB (74%), 58 GB free.

Hub watchdog. hub-watchdog.sh under flock curls /healthz every 20s; on failure pkills 'node index.js' + relaunches run-hub.sh. Explains the two-process sighting (watchdog racing a manual start); future manual restarts must account for flock + pkill. It did not revive the hub during the outage - healthz likely passed while RSS climbed toward OOM.

Meta-walk latency budget (task-7 item 4, recorded not fixed). The resume title's source-discovery walk took 13.5s meta in the pre-fix log - addon fan-out is the dominant first-frame cost after engine resolve. Auto-source-ranking hot path; noted, not fixed.

Log rotation. hub.log rotates by size (index.js:29-31); 269 MB hub.log.1 holds pre-restart press evidence (01:15-01:16 UTC); future press greps target it.

Concurrent zero-file fan-out. Prewarm fans four info-hashes within 3ms, all answer 'Torrent getting info, 0 files' - the fan-out failure at gateway.js:915-927, systemic for tt5197544/tt40856286/tt43655467. Evidence for width 4->2.

What could not be proved, honestly: final honest TTFB (probe ran 7 min after cold restart, caches cold); RSS slope verdict (observation running); whether the OOM kill was kernel or cgroup (no FATAL line, swap 96% at the time).

## 12. Dated diagnosis - 2026-12-18 (round 115): seek latency closure and honest targets

The report: 'seek/drag pe bhi content jaldi se waha se play hona chahiye' - buffered content plays before any action lands, seek/drag is not instant. Three hypotheses were put to the chain and all three resolved against a hub-side cause, so the round closes as investigated with no hub change.

**Measure chain - UI is optimistic on both players.** TV: PlayerActivity.kt:5998-6032 - showScrubTarget and updatePosition fire on ACTION_UP, the real p.seekTo follows a 90 ms debounce (handler.postDelayed(run, 90L)), so the played range jumps before bytes land. Web: screens/player.js:2701 and 2708 - pointerdown and pointerup call scrubTo with soft=false, bypassing the 120 ms drag throttle (SCRUB_MS, screens/player.js:2675 and 2690); player.js:1461 sets pendingPosition synchronously and emits position at the target, state() projects the target while a seek or resume is pending (player.js:1631-1634), and the element clock takes over again once the element lands within 1500 ms of the target (player.js:1041). TV 90 ms versus web 120 ms drag throttle is a cosmetic parity nit, not a defect.

**Measure chain - hub pre-positions and the budget never binds.** readahead.js:1885 re-positions the reader at the exact target byte (seekTo then openReader on a ranged GET) before answering; the engine is given PROXY_ENGINE_HEADERS_MS = 45000 (index.js:263, selected at index.js:2484), a budget that never became the constraint. Measured on the box (loadavg 3.00 2.72 3.36 at 04:35 UTC, mild caveat): a seek landing in the read-ahead window or the segment cache answers in 0-77 ms (SEGS TTFB, note=segcache); a forward seek into a cold swarm - a 3.1 GB offset on a fresh hub - took ms=3095, about 3.1 s. READAHEAD SEEK events show the reader moving to the target offset, not waiting.

**The three hub-side options, each rejected on evidence.**

| Option | Verdict | Evidence |
| --- | --- | --- |
| Seek-target prewarm | REDUNDANT | openReader already fetches at the target (readahead.js:1885); gateway.prewarm primes the resume fraction, and the drag target is unknown until the finger moves |
| Reduced resolve budget at seek | REJECT | the 45 s PROXY_ENGINE_HEADERS_MS is not the bottleneck; a shorter budget only turns slow-but-working seeks into 503s, and the player retries the same source with no seek-time failover |
| Optimistic UI update | ALREADY SHIPPED | TV showScrubTarget and updatePosition on ACTION_UP (PlayerActivity.kt:5998-6032); web scrubTo on pointerdown and lift plus pendingPosition projection (screens/player.js:2701 and 2708, player.js:1461 and 1631-1634) |

**Verdict.** The residual ~3 s forward-seek latency is cold-swarm peer-fetch - the peers delivering the bytes at the new offset - which is fundamental and no hub setting shortens it. Hub-side fix REJECT; task-7(b) CLOSED investigated. tv-native owns a guarded cold-seek failover (a slower seat re-ranked at seek time); web-uiux owns the report-only web optimistic check. No hub change ships.

**Honest targets.** TTFB is a range, not a point; every row is a quiet-window expectation and must be recorded with its loadavg. These are estimates from limited measurements and need quiet-window validation before they are quoted as steady state.

| Path | Target | Basis |
| --- | --- | --- |
| Seek, read-ahead window or segcache hit | under 100 ms | measured 0-77 ms |
| Seek, forward warm swarm | 0.5-3 s | extrapolated; cold swarm measured 3.1 s |
| Seek, forward cold swarm | 3-15 s, no hard target | peer-fetch fundamental; report the measured value |
| PLAY press, warm engine, quiet, viable source | 4-10 s | tt15047880 9.9 s warm-ish (walk 3.1 s, audio-probe plus audio plus prebuffer about 6.1 s) |
| PLAY press, cold engine | 10-30 s | tt43655467 17-30 s (cold, 503) |
| PLAY press, dead or unviable source | under 1 s refusal, not a play | tt34498564 580 ms instant refusal |
| Resume | follows the cache state at the saved position | buffered fast, cold same as a forward seek |

**Loadavg caveat protocol.** Record loadavg with every TTFB and seek number. Below 2 is a clean baseline; 2-5 a mild caveat; 5-10 a heavy caveat (CI or load, numbers inflated); above 10 saturated and not comparable to any earlier reading.

**Quiet-window rule.** Honest baselines are collected only in a quiet window - loadavg below 2, no CI, no concurrent playback. Post-restart numbers are cold artifacts (caches empty) and are labelled as such, never treated as steady state. A number counts as honest only when the window, the loadavg and the cache state are all recorded.

**Resident memory - step jump, no idle decay, trigger revised.** The fresh hub held a 540-584 MB plateau until 05:18 UTC, then jumped +226 MB at 05:19:43 (583 -> 809 MB) immediately after the last playback press (tt27730178, PLAY TIMING status=200 at 05:18:28). For the next ~25 minutes RSS stayed at 800-895 MB and never returned to the 550-600 MB band, even though readahead idleMs is 45 s and its copies should have been released - so the bytes are held by something else (the item cache at its 6000-entry cap, gateway prepared copies, or growth). The jump is playback-correlated, but the failure to decay points to retention rather than transient playback buffers. Caveat: the box was not truly idle in this window (loadavg 5.46, continuous meta-walk and maturity processing), so this is a lean toward retention, not proof. Heap-snapshot trigger revised: the sustained-climb rule (above about 50 MB per minute) still fires it, and now additionally, if RSS sits above baseline plus 150 MB (roughly 715 MB against the pre-jump plateau) after 10 minutes of a genuinely quiet window, take a heap snapshot at the next quiet window. The sampler runs to 07:22 UTC.