# V2 PLAYER DESIGN REFERENCE — pattern inventory for the chrome rebuild

Status: research-only, 2026-12-18. Owner: web-uiux. This is the pattern inventory the v2
shell currently lacks. User verdict on the v2 player: "functional toolbar, not a designed
player surface", nowhere near Netflix/Stremio-class UI. The rebuild conforms to this doc.
Read with V2-DESIGN-BRIEF.md (visual contract), V2-FEATURE-MAP.md (where each feature
lands), and p81 docs/MOTION-SPEC.md (motion contract, binding).

Method: knowledge-based inventory of living-room streaming UIs (Netflix, Prime Video,
Disney+/Hotstar, JioCinema, Stremio, Jellyfin/Plex, YouTube). No fabricated citations;
where a behaviour is named it is a known product behaviour, not a quoted source.

Quality bar for art/hero: p81 qa/glass/rr_hero_logos_final.png. Current v2 player state:
.ui-shots/r128-v2-w15-seek-desktop.png (degraded hub card over a bare stage),
.ui-shots/r127b-v2-w15-bar-phone.png (left-aligned equal-button toolbar + floating text
lines). Both confirm the verdict.

Reusable surface (consume, never reinvent): packages/design-kit/tokens.css (scale,
spacing, radius, type, colour, elevation, motion, focus tokens) and
components.css (sc-card, sc-rail, sc-modal, sc-toast, sc-button, sc-chip, sc-skeleton,
sc-brand). Motion timelines live in the v2 motion.js and MOTION-SPEC tokens only.

---

## 1. PLAYER — pattern inventory (deepest)

### P1. Chrome auto-hide + gradient scrim
- Best in class: Netflix, Disney+, Prime Video, YouTube. Controls and title fade out
  after ~3s of pointer/key idle; a top and bottom gradient scrim keeps chrome legible
  over bright art; any input brings chrome back with a fade+slide.
- Why TV-first: a living-room screen should be art, not UI. Permanent chrome is the
  "toolbar" failure the user named. Auto-hide + scrim is the single highest-impact fix.
- v2 status: LANDED (wave 16, hub player). `.sc-player__scrim--top/--bottom` gradient
  bands; `wake()` + `root.dataset.idle='1'` after pointer/key idle; chrome exits at
  --motion-med with the 8px slide; any input re-enters. Escape hides chrome first, then
  leaves the stage. Proven: idle-hidden frame shot (w16-hubchrome-1920.png).
- Adaptation: add a `.sc-player__scrim` (top+bottom linear-gradient) and an idle timer in
  motion.js that toggles `.sc-player--idle` on the root; chrome enters/exits at
  --motion-med with an 8px slide (MOTION-SPEC §6). Reuse --motion-med/--ease-arrive/--ease-exit.
- Token growth: NEW --scrim-top / --scrim-bottom (gradient stop colours over video).
  --modal-scrim is a flat rgba and cannot carry a gradient; do not overload it.

### P2. Transport hierarchy (centered play cluster + flanking time readouts)
- Best in class: Netflix, Disney+, Prime Video center a play/pause cluster with the
  position and duration readouts flanking the scrubber (position left, duration right).
  YouTube is the outlier (left-aligned) and reads as a utility, not a stage.
- Why TV-first: a centered cluster is the remote/D-pad target and the eye's resting
  point over art; equal left-aligned buttons read as a settings row.
- v2 status: LANDED (wave 16, hub player). Seek row carries [position] [scrubber]
  [duration]; the transport cluster (skip-back, play, skip-forward) is centered beneath
  it; mute/volume, gear and fullscreen sit in a right utility corner. Play is a filled
  brand disc at 1.24x; the rest are round icon buttons (icons.js, drawn SVG). The
  left-aligned text-button toolbar is gone.
- Adaptation: rebuild the control row as a centered cluster: [position] [scrubber]
  [duration] on one line, then a centered play/prev/next group beneath; mute/volume and
  fullscreen move to a right utility corner. Use sc-button for the cluster, sc-chip for
  utilities. Consume --button-gap, --gap.
- Token growth: NEW --player-bar-h (control cluster height; --nav-h is page nav, wrong job).

### P3. Time typography (tabular-nums, size hierarchy, position vs duration)
- Best in class: Netflix/YouTube/Prime render clocks in tabular (monospaced) digits so
  the width never jitters as seconds roll; position is larger/brighter than duration.
- Why TV-first: a jittering clock over art is the cheapest "not designed" tell; a TV
  viewed from across a room needs a stable, readable clock.
- v2 status: LANDED (wave 16, hub player). `posEl`/`durEl` are separate spans: position
  at --t-clock (24px*--s) in --ink, duration at --t-clock-dim (18px*--s) in --ink3, both
  tabular-nums. The old single `.sc-player__time` span is retired.
- Adaptation: split position and duration into two spans; position uses a larger
  --t-clock with font-variant-numeric: tabular-nums, duration smaller in --ink3.
- Token growth: NEW --t-clock (size token) + apply tabular-nums at the component, not a
  parallel font. Do not add a new font-family.

### P4. Scrub UX (hover/drag preview, buffered range, chapter markers, optimistic paint)
- Best in class: Netflix hover shows a thumbnail preview bubble that follows the pointer
  and a buffered-range underlay; Disney+/Prime add chapter markers; all four paint the
  handle optimistically on drag. YouTube shows preview thumbnails on hover.
- Why TV-first: a remote user scrubs blind; a buffered underlay and preview tell them
  what is local vs remote before they commit. Optimistic paint is already a Scenix
  invariant (p81 player.js projects the target while a seek is pending).
- v2 status: PARTIAL. Optimistic scrub present (screens/player.js :693-711 "Optimistic
  scrub: the clock and the seat line follow the hand at once"), but the bar is a plain
  `<input type=range>` (:143-151, :912-919): no buffered underlay, no preview, no chapters.
- Adaptation: wrap the range in a `.sc-player__scrub` with a buffered-range `<i>` underlay
  (reuse sc-card__progress idiom, components.css :91-103) and a pointer-following preview
  bubble gated behind (hover:hover)+(pointer:fine). Chapter markers optional (needs meta).
- Token growth: NEW --track-buffered (buffered underlay colour). --track exists for the
  unfilled track; buffered needs its own.

### P5. Title/context overlay over scrim
- Best in class: Netflix/Disney+ show the title (and series/episode) over the scrim at
  chrome-enter, fading with it; the art stays the hero.
- Why TV-first: confirms "what am I watching" without leaving the stage; replaces the
  current floating text lines that sit over the art with no hierarchy.
- v2 status: LANDED (wave 16, hub player). `.sc-player__titlecard` over the bottom scrim:
  title (--t-h3) + meta line (--t-meta, --ink2); the identity line until the hub answers,
  then the seat file name. Fades with the chrome on idle. On the phone tier it sits in
  flow beneath the video (never absolutely over the status rail).
- Adaptation: a `.sc-player__titlecard` over the scrim: title (--t-title), meta line
  (--t-meta, --ink2), and the honest continue-watching line when a saved point exists.
  Fades with chrome (P1).
- Token growth: none (reuse --t-title/--t-meta/--ink2/--scrim-*).

### P6. Skip-intro / next-up / episode-picker
- Best in class: Netflix "Skip Intro" button appears in a window and auto-advances to a
  next-up card; Disney+ shows a next-up card; YouTube offers an episode picker in its
  settings sheet.
- Why TV-first: episodic viewing is the living-room default; a next-up card is the
  difference between "app" and "file player".
- v2 status: MISSING as UI. Only an autoplay-next seat line exists
  (screens/player.js :1133-1141); no skip-intro button, no next-up card, no picker.
- Adaptation: skip-intro as an sc-chip pinned above the control cluster during its
  window; next-up as a centered sc-modal-style card reusing the modal panel motion;
  episode-picker as a list inside sc-modal (P7).
- Token growth: none beyond reusing sc-modal/sc-chip.

### P7. Settings sheet (audio / subtitle / speed / quality) via sc-modal
- Best in class: Netflix/Disney+/YouTube/JioCinema put audio, subtitles, playback speed
  and quality in one gear-opened sheet with grouped lists, not inline controls.
- Why TV-first: one sheet is one D-pad focus context; inline selects scatter focus and
  read as a form.
- v2 status: PARTIAL (wave 16, hub player). The gear icon opens one sc-modal
  ("Playback settings") with grouped chip rows: Audio (chips per track, aria-pressed on
  the selected one, switching re-seats via the hub) and Subtitles (honest count note).
  Speed/quality groups land with the auto-play wave; the inline audio chip row stays as
  the at-a-glance affordance.
- Adaptation: a gear sc-chip opens one sc-modal (components.css sc-modal) with four
  groups (Audio, Subtitles, Speed, Quality) as sc-chip rows; reuse the modal spring
  (--motion-slow/--ease-spring). Consume existing sc-modal; no new component.
- Token growth: none.

### P8. Phone gesture layer
- Best in class: YouTube/Netflix mobile: double-tap left/right = -10/+10 seek with a
  ripple; vertical swipe on left half = volume, right half = brightness; single tap
  toggles chrome.
- Why TV-first(phone): touch users get seek/volume without aiming at a thin bar; the
  current phone bar (r127b-v2-w15-bar-phone.png) forces aiming.
- v2 status: MISSING. No gesture handling in screens/player.js; phone tier only resizes.
- Adaptation: a pointer-event gesture layer on the stage (double-tap zones, vertical
  swipe axes, tap-to-toggle) gated to (pointer:coarse); hints as a one-time sc-toast.
- Token growth: none (behaviour + existing tokens).

### P9. D-pad / remote ergonomics
- Best in class: TV apps (Netflix, Disney+, Jellyfin, Plex) define a player focus order
  (scrubber -> play cluster -> utilities), OK = play/pause, Back = hide chrome then exit,
  and a focus ring that glides between chrome controls.
- Why all tiers: the remote/D-pad is the primary input on a living-room screen, but
  desktop keyboard and phone must honor one coherent focus order and OK/Back semantics
  too; undefined player focus order means the remote walks the page behind the video on
  every tier. User decision: one focus manager, three tiers — remote ergonomics is not a
  future-TV-only concern.
- v2 status: MISSING player-specific order. The generic ring manager reaches controls but
  the player defines no order/OK/Back semantics (screens/player.js has no focus-order or
  keydown map for chrome).
- Adaptation: declare a player focus sequence consumed by the ring manager; map OK to
  play/pause and Back to chrome-hide/exit; focus ring glides at --row-scroll-ms
  (MOTION-SPEC §8). Reuse --focus-ring/--focus-ms.
- Token growth: none.

### P10. Motion (chrome enter/exit, morph from detail, reduced-motion)
- Best in class + contract: p81 MOTION-SPEC §6 — player controls reveal/hide with fade +
  8px slide at --motion-med; stall copy pulses opacity, never layout; the time badge ticks
  scale on seek commit. Focal morph (card->detail) at --motion-focal. Reduced motion swaps
  morph for a 120ms opacity cross-fade.
- Why TV-first: motion that acknowledges input without blocking the remote is the
  difference between premium and janky.
- v2 status: PARTIAL. sc-* components carry motion (components.css transitions) and the
  stall card exists (screens/player.js :34-35, :858-865), but the player chrome has no
  enter/exit timeline and no morph hand-off from the detail card.
- Adaptation: drive chrome enter/exit and the time-badge tick from motion.js; the detail
  card morph hands its art to the player stage at --motion-focal; reduced-motion gate in
  motion.js governs all of it. No new timeline module (SSOT: motion.js owns timelines).
- Token growth: none (MOTION-SPEC tokens already exist).

### P11. Honest status lines inside designed chrome (Scenix-specific)
- Best in class: none — commercial apps hide status. Scenix's core promise is the opposite:
  the player narrates every wait ("Playing the hub copy.", "Re-seated at MM:SS.", the
  engine-walking line). The design job is to make honesty look designed, not floating.
- Why TV-first: an honest line that floats as plain text over art reads as a debug overlay
  (exactly r127b-v2-w15-bar-phone.png). Inside a designed status rail it reads as product.
- v2 status: LANDED (wave 16, hub player). `.sc-player__statusrail` — one bottom-left
  card over the scrim: state word as a chip (role=status, aria-live=polite) + narration
  as --t-meta text. The stall card (WARMING UP / STALLED) stays centered. One fact,
  one place.
- Adaptation: move the three honest lines into a `.sc-player__statusrail` — a single
  bottom-left card over the scrim with an sc-chip for the state word and --t-meta text;
  the stall card (WARMING UP / STALLED) stays centered. One fact, one place (SSOT).
- Token growth: none (reuse --panel-scrim/--chip-bg/--t-meta).

---

## 2. HOME and DETAIL — secondary brief (half depth)

### H1. Rail hover/focus treatment
- Best in class: Netflix/Disney+ scale the card and glow the ring on hover/focus; the
  child surface carries the lift so the element never slides under the pointer.
- v2 status: PRESENT. sc-card hover lift + focus ring (components.css :44-46, sc-focus).
- Adaptation: keep as-is; ensure the player never regresses it.

### H2. Billboard hierarchy
- Best in class: Netflix/Disney+ hero = backdrop art + logo wordmark + meta + Play and
  More-info buttons, one authored focal moment.
- v2 status: PARTIAL. Billboard present in home.js (feature map §1 row 1 LANDED) but the
  logo-wordmark-over-backdrop treatment is not yet the bar (rr_hero_logos_final.png is).
- Adaptation: logo wordmark over backdrop, Play + More-info as sc-button cluster.

### H3. Logo-vs-poster art treatment
- Best in class: Netflix uses the transparent logo wordmark over the backdrop in heroes
  and keeps plain posters in rails; p81 rr_hero shows exactly this.
- v2 status: PARTIAL (poster art landed; logo wordmark treatment pending).
- Adaptation: logo wordmark in hero only; posters in rails. Never a second wordmark.

### H4. Detail hero + cast row + play CTA prominence
- Best in class: Netflix/Disney+ detail = backdrop hero, title, meta, prominent Play,
  cast row, then shelves.
- v2 status: PARTIAL (hero + rails landed; cast/rating/trailer slots missing, feature map
  §1 row 2).
- Adaptation: hero stage with scrim + title (fix A), prominent Play sc-button, cast row
  as sc-card thumbs, then shelves.

---

## 3. Gap map and rebuild order

| Pattern | Best-in-class behaviour | v2 status | Effort |
|---|---|---|---|
| P1 chrome auto-hide + scrim | Netflix/Disney+/Prime/YouTube fade + gradient scrim | landed (wave 16) | M |
| P2 centered transport cluster | Netflix/Disney+/Prime centered cluster + flanking clocks | landed (wave 16) | M |
| P3 tabular time typography | Netflix/YouTube stable monospaced clocks, position>duration | landed (wave 16) | S |
| P4 scrub buffered/preview/chapters | Netflix hover preview + buffered underlay; Disney+ chapters | landed minus chapters (r210): buffered underlay hub tier, pointer-following preview bubble both tiers on fine pointers | M |
| P5 title overlay over scrim | Netflix/Disney+ title+meta over scrim | landed (wave 16) | S |
| P6 skip-intro / next-up / picker | Netflix skip-intro + next-up; YouTube picker | landed both tiers (fixture complete r209 incl. episode picker; hub r212: skip-intro pill + shared next-up card owner over mock-hub playlist-order intro/next metadata; picker stays fixture-only - hub catalog has no series grouping yet) | M |
| P7 settings sheet (sc-modal) | Netflix/Disney+/YouTube gear sheet | partial (audio+subtitles landed wave 16; speed/quality pending) | M |
| P8 phone gesture layer | YouTube/Netflix double-tap + swipe | landed (r208) hub tier: double-tap seek + ripple, swipe volume/brightness HUD, tap-toggle chrome, one-time hint; fixture tier deferred - no media element for honest bytes | M |
| P9 D-pad focus order / OK/Back | Netflix/Disney+/Jellyfin/Plex player focus map | missing | S |
| P10 chrome motion + morph + reduced | MOTION-SPEC §6 | partial | S |
| P11 honest status in designed chrome | Scenix-specific (status rail) | landed (wave 16) | S |
| H1 rail hover/focus | Netflix/Disney+ child lift + ring | present | — |
| H2 billboard hierarchy | Netflix/Disney+ hero | partial | M |
| H3 logo-vs-poster | Netflix logo wordmark hero | partial | S |
| H4 detail hero + cast + CTA | Netflix/Disney+ detail | partial | M |

Rebuild order (user decision 2026-12-18): PLAYER CHROME FIRST, then the home+detail
cascade in the same visual language — not whole-app-at-once. Remote-first across all
tiers: desktop and phone chrome honor the same D-pad focus order + OK/Back semantics as
the TV; one focus manager, three tiers. So the order starts from the player patterns that
make D-pad focus legible on the chrome: P9 (focus order + OK/Back map) together with P2 +
P3 + P11 — the "designed vs toolbar" verdict and a legible focus ring in one pass. Then
P1 + P5 (auto-hide + scrim + title overlay) so the stage reads as art. Then P4 + P7
(scrub underlay/preview + settings sheet) for control depth. Then P6 + P8 for flow and
touch. P10 rides along (motion.js). H2-H4 cascade after the player, sharing the player's
visual language.

Patterns that must land before any v2 screen can honestly claim parity: P1, P2, P3, P9,
P11. Without them the player is still the toolbar the user rejected and its focus is
illegible on every tier.

---

## 4. Constraints (binding)

- p81 docs/MOTION-SPEC.md rules stay binding: mild overshoot never elastic (--ease-spring
  is capped), transform/opacity only, blur confined to modal backdrops, reduced-motion
  degrades to stillness/120ms cross-fade, one motion module (motion.js) owns every
  timeline, route change kills in-flight timelines.
- SSOT one-fact-one-module: honest status words stay in core/mock-source.js (W5); motion
  timelines stay in motion.js; tokens stay in tokens.css (+ motion.css). No parallel system.
- Consume existing tokens/components (sc-modal, sc-chip, sc-card, sc-button, sc-rail);
  where a token must grow, add it to tokens.css with a name stated in this doc
  (--scrim-top, --scrim-bottom, --player-bar-h, --t-clock, --track-buffered) — never invent
  a competing scale.
- Remote-first across all tiers (user decision): one focus manager governs desktop, phone
  and TV; focus order and OK/Back semantics are defined once and honored on every tier.
  Remote ergonomics is not a future-TV-only concern.
- No banned terms; zero CJK glyphs anywhere in code, comments, commit messages or docs.
- Research-only: this task edits no code in packages/ and no product behaviour.