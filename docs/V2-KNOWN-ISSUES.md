# V2 known-issues ledger: nothing stale ships

Purpose: every issue known in the p81 line (web UI, TV app, streaming core,
platform) gets one row here with its v2 policy and the proof that closes it.
A v2 slice ships only when every row that applies to it is green. Issues do
not migrate by habit; they migrate only through a named ported module with a
golden fixture, or they are replaced by a design rule that makes them
impossible. Environmental upstream flakiness is not app code and gets no row
beyond the honest-diagnostic rule (U2).

Policy vocabulary:
- FIXED-BY-DESIGN: v2 mechanism makes the class of bug impossible; proof shot
  or eval named per row.
- PORT-WITH-FIX: logic ports into packages/core as a pure module; the old
  defect is closed in the same port, fixture proves old-vs-new.
- CARRY-GATE: behavior must survive into v2; proof named.
- DO-NOT-PORT: old behavior was wrong or incidental; v2 must not inherit it.
- ENVIRONMENTAL: upstream/host flakiness; handled by honest badges and the
  sick ledger, never by hiding.

## Web UI rows

W1 Caption-below overflow on long titles (fixed p81 087052b). Policy:
FIXED-BY-DESIGN. sc-card owns one caption layout rule (caption never escapes
the card box at any --s step). Proof: r116-v2-caption-longtitle.png, desktop
and phone.

W2 Phone-tier layout regressions (fixed p81 087052b). Policy: CARRY-GATE plus
FIXED-BY-DESIGN. Phone tier is first-class in shell-web, not a squeeze of
desktop. Proof: every phone shot captured with --touch at 390x844.

W3 Hover previews must stay gated to fine pointers. Policy: CARRY-GATE.
Hover lift and hover preview live behind (hover:hover) and (pointer:fine)
only; touch devices get press feedback, never hover ghosting. Proof: eval of
the computed matchMedia gate plus a --touch shot showing no lift.

W4 Profile gate privacy. Policy: CARRY-GATE, strengthened. The gate never
shows the previous profile's history in any form, including skeletons and
empty states. Proof: seed profile A, reload into gate, shot r116-v2-gate.png,
then enter B and shot the clean home.

W5 Stall copy honesty. Policy: PORT-WITH-FIX. The player placeholder narrates
the exact stall and heal copy the runbook standardizes (including the heal
string and the stall tally at 2 and 5), sourced from one core module, not
per-screen strings. Proof: r116-v2-stall.png with the copy visible.

W6 Audio chip language parity (old LOW item). Policy: FIXED-BY-DESIGN. The
audio chip renders lang plus channels plus label from stream.audio[] facts;
a track without facts renders no chip instead of a wrong one. Proof:
r116-v2-audiochips.png.

W7 Doubled hero wordmark on narrow screens. Policy: FIXED-BY-DESIGN. The hero
wordmark scales through --s and collapses to the mark alone below the tablet
step; it never renders twice at any width. Proof: r116-v2-hero-narrow.png.

W8 Motion oscillation class (p81 RCA: client clock was clean; upstream stall
looked like clock jitter). Policy: FIXED-BY-DESIGN. One motion module owns
every timeline; route change kills in-flight timelines; no per-screen timers.
Proof: interrupt eval (rapid route changes) leaving no orphan timeline, noted
in report.

W9 Hub-proof wiring: the `?hub=` override is a probe URL that may carry a path;
the request base must be its ORIGIN only, or endpoint paths stack onto the
probe path (`…/healthz/app/v1/play` → 404 → "hub did not answer" card on a
healthy hub). Policy: FIXED-BY-DESIGN. `hub-port.js` `base()` parses the
override with `new URL(...).origin`; an unparseable override falls back to
same-origin instead of sending requests to a broken base. Proof: mock-hub
(8897) + `?hub=http://127.0.0.1:8897/healthz` seats a copy end-to-end;
shots w16-hubchrome-1920.png / w16-hubchrome-phone3.png.

W10 Playback-failure copy honesty on the hub path. Policy: FIXED-BY-DESIGN.
The element `error` card says "This copy will not play" with a retry/back
note; the mock-library wording (`notFound`) is reserved for mock ids only,
and the designed chrome stays up over the card. Proof: w16-hubchrome-phone3.png.

W11 Phone-tier titlecard overlap. Policy: FIXED-BY-DESIGN. On the phone tier
the title card sits in flow beneath the video (static position), never
absolutely over the status rail. Proof: w16-hubchrome-phone3.png at 390x844
--touch.

## Streaming core rows

Wave 13 progress: web playback is live in hub-backed mode - the shell player
POSTs /app/v1/play and seats the hub copy in a real <video> with honest
status lines (negotiating, buffering, playing, stalling, ended, refusal).
Mock mode keeps the session demo untouched; audio track switching and
subtitle rendering stay out of this wave.

Wave 16 progress: the hub player's chrome is rebuilt to the designed spec -
scrims, auto-hide, centered transport cluster, tabular clocks, title card,
status rail, gear-opened settings sheet with audio chips (switching re-seats
via the hub). The `?hub=` override now resolves to the origin (W9). Proof
shots under .audit-shots/ (w16-*).

S1 Redirect-blind reads (fixed p81 e099be8 in readahead). Policy:
PORT-WITH-FIX, stronger. In v2 every read path shares ONE chain walker with
the probe, so probe and read can never disagree again. Golden fixture: a
local 2-hop redirect chain, heldMB must land bytes on both paths.

S2 Sick-ledger paydown missing on the ranges path (fixed e099be8). Policy:
PORT-WITH-FIX. The ledger is one core module; append and ranges absorb share
the paydown rule. Fixture: time-phased flaky host shows paydown on both.

S3 Side-tail probe answers 302 without location and forwards to the player
(documented-not-fixed in p81). Policy: DO-NOT-PORT. v2 core closes it in the
Phase A port: the same chain walker owns probe and read, and a hop without
location is a charged failure, never a forward. Acceptance: a unit fixture
with a location-less 302.

S4 Stall watchdog semantics (6s threshold, heal cooldown, one heal per copy,
everMoved gate). Policy: PORT-WITH-FIX as a pure module with fixtures; the
player placeholder demonstrates the states.

S5 Source ranking verdict semantics ("unavailable" means answered-but-slower;
clients must not silently exclude). Policy: CARRY-GATE with honest badge: the
client shows what the verdict was, in plain words.

S6 Timeout-class backoff: DO-NOT-PORT as a change. p81 verdict was "no
change justified" (cushion-full burst, cushion-edge stall). v2 keeps the same
behavior; any future change needs new evidence, not habit.

## TV app rows

T1 Error kickers, carrier census line, stall tally, early-end guard (fixed
p81 14d4616). Policy: PORT-WITH-FIX. One core state machine produces the
kicker word, the census line and the tally; the TV shell and the web shell
render the same facts. Proof: web placeholder shots carry the same words.

T2 Focus escaping an error card to controls behind it (p81 observation).
Policy: FIXED-BY-DESIGN. focus.js is the single owner; a modal card traps
focus and restores to the anchor. Proof: modal trap eval (focus stays inside
the card across Tab cycles) plus shot.

T3 Theme pack integrity unverified (sha256 declared, never checked). Policy:
FIXED-BY-DESIGN. theme-sdk validates pack schema at load and rejects a bad
pack with a fallback and an honest log line; no silent wrong colors. Proof:
bad-pack rejection unit run noted in report.

## Platform rows

U1 Upstream host flakiness (chronic down families, 403s, flaps). Policy:
ENVIRONMENTAL. v2 keeps honest diagnostics and the sick ledger; it never
hides a flap behind a spinner.

U2 Hub optionality. Policy: CARRY-GATE, binding. HubPort absence degrades
nothing except the extras it vouches for; the standalone badge reads plainly.
Proof: r116-v2-nohub.png with the hub URL pointed nowhere.

U3 Theme geometry drift. Policy: CARRY-GATE. Geometry is identical across
all five packs; packs change color and surface tokens only. Proof: one shot
per pack at the same viewport, geometry eval equal.

X1 CJK glyph leak class. Policy: CARRY-GATE as a hard scan on every slice,
code, comments, commits, filenames and shots alike.

X2 Zoom and per-theme font scaling on web or mobile. Policy: DO-NOT-PORT.
DESIGN.md rule: no zoom; sizes multiply by --s only.

## Visual layer rows (user verdict 2026-12-18)

The skeleton shell's visual layer was rejected by the user ("pura bakwas,
current UI-UX se acha; bina kisi study/research k kuch bhi screens"). These
rows record every flagged defect with its brief-driven fix. All V rows stay
open until the named proof lands; the preview URL stays frozen meanwhile.
Vocabulary extension: PENDING means the fix is assigned and the brief section
is named, but no proof shot exists yet.

V1 Screens do not scroll vertically. Policy: FIXED-BY-DESIGN. Route containers
own vertical scroll, rails keep horizontal scroll. Proof: PENDING, brief
section 6, scrolled-bottom shot per screen.

V2 Search reachable before a profile is selected, which is a privacy lie
because no shelf exists to search. Policy: FIXED-BY-DESIGN. Link hidden and
route blocked pre-profile with an honest toast. Proof: PENDING, brief section
3, gate-time nav shot.

V3 Raw theme ids exposed as primary labels in settings. Policy:
FIXED-BY-DESIGN. Friendly name primary, id muted secondary. Proof: PENDING,
brief section 4, settings shot.

V4 Gradient-only fixtures made every screen look empty next to the incumbent.
Policy: FIXED-BY-DESIGN. Fixtures carry real poster and backdrop URLs from the
hub catalog; gradient is fallback only. Proof: PENDING, brief section 7.

V5 Letter-span brand mark instead of the real mark. Policy: FIXED-BY-DESIGN.
design-kit brand-mark.js inline SVG ported from the p81 vector. Proof:
PENDING, brief section 2, nav and gate shots.

V6 Chrome weaker than the incumbent (no pill nav, no profile chip cluster).
Policy: FIXED-BY-DESIGN. Pill nav container plus post-profile chip and gear.
Proof: PENDING, brief section 3.

V7 Visual slices were built without a research or brief pass. Policy:
FIXED-BY-DESIGN. docs/V2-DESIGN-BRIEF.md is the governing document; no visual
slice ships without brief-compliant proof shots. Proof: this section plus the
brief commit 6c984dc.

## V-row proof pass (lead review, 2026-12-18, run9/run10 shots)

V1 scroll PASS: run9-home-bottom-desktop.png and run10-home-bottom-phone.png
show rails below the fold with working vertical scroll.
V2 search pre-profile PASS: run9-search-blocked.png shows the blocked search
with the "Choose a profile first" toast.
V3 theme ids PASS: run9-settings-desktop.png shows friendly names as primary
labels with muted pack ids.
V4 real art PASS: hero and rails carry photographic art, no gradient
rectangles; gradient stays the fallback only.
V5 brand mark PASS: run9-home-desktop.png shows the mark glyph clean beside
the wordmark, and the settings re-shoot after the V8 fix shows the same
clean lockup on every route; the letter-span mark is deleted.
V6 chrome parity PASS: pill nav plus post-profile chip and gear on desktop
(run9-home), mark plus dot collapse on phone (run10-home).
V7 research pass: docs/V2-DESIGN-BRIEF.md is the recorded research artifact.

V8 Settings route defects (lead review). D1 brand mark overlaps the
wordmark on the settings route only; D2 settings layout is not deliberate -
the first card hides under the floating nav and cards sit in a narrow center
column with one orphan card; D3 the fifth pack friendly name reads "Game"
where the pack identity is Console. Policy: FIX-BY-DESIGN in the brand-mark
component and the settings screen grid. Proof: settings desktop and phone
re-shots plus a home re-shoot after D1.

## QA closure addendum (2026-12-18, web-uiux p81 closure + tv-native interim)

U3 re-scope, accepted. p81 packs carry per-layout spacing BY DESIGN, so
"geometry identical across all five packs" does not hold there: fingerprint
(gutter/gap/rowGap/panelPad/listItem/heroBottom) is dark=ember=76/20/34/28/14/110,
scene=72/20/34/28/88/100, kids=60/20/34/28/112/100, console=80/24/38/30/88/96.
Client-side pack apply is unreachable (module-internal) and ?theme= is not
honored, so cross-pack fingerprinting needs the household Settings PIN.
v2 keeps its own rule (DESIGN.md: packs never change geometry; color and
identity repaint only) for the shell phase; per-pack spacing variants are
recorded here as a post-shell enhancement candidate, not lost.

W1 p81-side below-caption shot stays PENDING the Settings PIN; the v2 row
proof (r116-v2-caption-longtitle.png) is unaffected.

W6 p81 natural proof is ENVIRONMENTAL-blocked with evidence: the degraded
catalog exposes no stream.audio[] facts on ids tt39045215, tt40855841,
tt21357150, tt48310712, tt38589436, tt32890033. The v2 row proof stands.

W7 p81 natural proof is ENVIRONMENTAL-blocked with evidence: the degraded
catalog has no hero row (billboards:0), and detail surfaces show the movie
title, not the Scenix hero wordmark. Re-proven on p81 when a hero-bearing
catalog returns; the v2 row proof stands.

T4 Saved spot drifts across sessions (tv-native BUG-2): the hold guard reset
the stored spot at failover start (start() around line 2610), moving
6316690 to 114255 between sessions. Policy: PORT-WITH-FIX — the progress core
module owns hold semantics; the TV fix skips the reset while a hold is active
and releases on viewer pass. Proof: post-fix three-session spot check
A/B/C (log timestamps 07:12-07:43) shows a single fallback fire, the hold
intact across a zero-play session, and the spot persisted from B to C with no
zero-reset; device shots r118-tv-29 through r118-tv-32; interim proof
r118-tv-28 shows the resume fallback firing once and first frame at +20.5s
after the earlier loop fix.

T5 TV runtime proof on the Sony device (adb authorized). Policy: CARRY-GATE.
Honest error cards (CANNOT PLAY with carrier census, failover-exhaustion with
per-copy starvation measurements, quality sheet with seed counts and a
mislabeled-copy flag), mid-play buffering with an honest audio note, and
mid-film resume on device all carry the same words the web shell renders.
Proof: r118-tv-12 through r118-tv-32 plus the post-fix log timestamps above.

TV cards not naturally fireable tonight are recorded with their attempts, not
forced: WARMING UP and STALLED need stall shapes this LAN does not produce
(every copy either connects or dies inside 10-15s), the 2/5 tally needs two
buffer edges on one source which the hub does not emit now, and early-end needs
a truncated stream. Mechanism code is cited (PlayerActivity.kt:449-466
ensureBufferWatch) and the resume path is proven live on device.

## V2 web resume and the offset truth (wave 14 / 14.1)

Browser-local resume rides the hub: the saved spot goes into the play POST as
positionMs and the hub seeks the copy with ffmpeg -ss on the INPUT. That makes
the element timeline 0-based relative to the offset while the media runs from
the saved point, so every clock, save and gate in the v2 player reads media
time = element time + the remux URL's start= offset (wave 14.1, commit 88d6c50;
runbook bullet in docs/V2-DEPLOY-RUNBOOK.md). Proof: seeded 60000ms resume shows
the offset clock at 01:00 before the first frame (r127-v2-w14-seeded-desktop.png)
and a natural two-generation resume lands on the saved point (r127-v2-w14-
offset-desktop.png).

Two honest limits recorded, not hidden: (1) on non-seekable http seats the -ss
discard delays the first byte, so a resumed copy can sit at readyState 0 for a
while with the resume line telling the truth; (2) a dead seat fails at the hub
body phase after the play POST already answered 200 (hub log 2026-12-18T12:24Z,
"the engine served nothing to ffmpeg in 25000ms"), which no wave-13 refusal card
covers - the silent-src first-frame watch closes that gap in wave 15.

## Port ledger rule

Every p81 module that lands in packages/core gets a row in docs/PORT-LEDGER.md
(old path, new path, fixture name, defects closed). A module with no row does
not exist in v2. A module that cannot be ported cleanly is recorded with its
reason instead of being duplicated as a second truth.

## Wave 3 (2026-12-18): profile persistence + fixture pairing

| id | defect | status | proof |
|----|--------|--------|-------|
| V9 | The shell gate kept the picked profile in memory only; every reload dropped back to the gate and the webshot seed protocol could not land on home in any build. p81 persists the pick; v2 must too. | FIXED | gate click writes `scenix.profile`, boot re-resolves the stored id against the source (unknown id falls back to the gate), settings "Switch profile" clears it. Live proof: desktop click then reload stays on home (r119-v2-live-reload-desktop.png), phone live home with chip (r119-v2-live-home-phone.png). Harness fact: the webshot chrome profile was shared across runs until the mkdtemp fix synced to both worktrees, so localStorage leaked a pick from one run into the next and masked gate-first-visit; first-visit gate proof is r119-v2-live-gate-desktop.png |
| N1 | Billboard pairs a mock title with a mock art URL independently, so the headline can disagree with the art behind it ("Copper Sky" over Zee Dil Se artwork). Mock-only artefact; real catalog art arrives paired from the source. | CLOSED r190 | mock-source.js item() now takes title+art as one pair (comment L123-127); live proof r190-c-phone-browse.png ("Aadi Anant" over its own Devanagari-logo art, "The Great Grand Superhero" over its poster) and r190-b-phone-detail.png ("Dil Se" over the Z DIL SE logo band) |
