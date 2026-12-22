# V2 REF-APP CONFORMANCE — reference-app inventory + conformance map (player-first rebuild)

Status: research + doc only, 2026-12-18. Owner: web-uiux. This is the implementer's ground
truth for the player-chrome rebuild and the home/detail cascade. Read with
docs/V2-PLAYER-DESIGN-REF.md (P1-P11 + H1-H4 patterns), docs/V2-DESIGN-BRIEF.md (visual
contract), and p81 docs/MOTION-SPEC.md (motion contract). Mode: faithful-adaptation —
structure matches the reference app; every deviation is documented in §4.

NAME HYGIENE (absolute): the reference repo's name, owner handle, and its screenshot brand
string NEVER appear in any Scenix artifact. This doc calls it "the reference app". The two
repo-root theme/plugin files carry the reference brand in their FILENAMES, so they are
cited by stylesheet/plugin + section number + line (e.g. "theme §12:2749"), never by path.
Relative paths (app/src/..., tv/app/..., screenshots/...) carry no name and are cited as-is.
Protocol behaviour may be attributed to "Stremio" (the addon/stream protocol the reference
app themes). The three banned product terms appear zero times in this doc.

METHOD: the reference web UI is a Stremio-based player restyled and extended by the repo's
theme stylesheet + plugin script; the repo's app/src is a desktop shell (title bar, nav,
modals). Screens are inventoried from the theme stylesheet sections, the plugin script,
app/src components, and the 21 screenshots. Geometry/copy quoted from source and screenshots
are verbatim; line numbers are current at time of writing.

---

## 1. SCREEN INVENTORY (reference web UI)

Routes/screens, with layout, chrome, states, animation, breakpoints, copy:

- BOARD / HOME (theme §4 "Board", §6 "Billboard", §7 "carousel arrows + preview + rating";
  screenshots/home.jpg, tv-home.jpg). Full-bleed billboard with a LEFT overlay block; below,
  horizontal carousels ("rows"). Nav floats over the billboard and turns solid on scroll
  (theme §4:169). Rail header = row title left + "See All" right (theme §4:482-512). Card
  hover shows arrows + preview card + rating badge (theme §7:1265+; screenshots/hover.webp,
  preview.webp). States: idle / hover (preview) / focus / empty.
- DISCOVER / LIBRARY / SEARCH / CALENDAR (theme §9:2225; screenshots/discover.jpg). Grid of
  poster cards, filter bars.
- DETAIL (theme §8:1859; screenshots/detail.jpg). Left meta column over backdrop + right
  streams panel (see §3 below).
- PLAYER (theme §12:2739, §21:4629; screenshots/player.jpg, tv-player.jpg). See §2 below.
- STREAMS PANEL (part of detail; screenshots/streams.jpg). Right column: addon-order/provider
  dropdowns, "N streams", stream rows (provider + Rent/Buy/Subscription), "Install addons".
- SERIES (theme §4/§5; screenshots/series.jpg, tv-series.jpg). Episode rows within detail.
- SETTINGS / ADDONS (theme §10:2392; screenshots/settings.jpg). Grouped toggle/select rows.
- PICTURE PANEL (plugin; screenshots/panel.jpg). Upscaled-canvas enhancement controls
  (theme §22:4760).
- WATCH PARTY (plugin; screenshots/party.jpg). Co-watch overlay.
- REVIEWS (plugin; screenshots/reviews.jpg). Ratings/reviews panel (theme §7).
- MODALS / OVERLAYS (app/src/components: prompt-modal, update-modal, plugin-settings-modal;
  toast; theme §11:2639). Backdrop-blur panel, scale-in.
- TV app (tv/app, tv-player.jpg, tv-remote.webp). Leanback focus model; see §2 P9.

Breakpoints: theme uses rem + a --dx-gutter token; TV tier switches row/preview behaviour
(plugin "liteMode" for slow TV boxes, plugin:205). Phone tier inherits the web layout.

Verbatim copy samples (screenshots): rail title "Popular - Movie"; buttons "See All", "Play",
"More Info", "Trailer", "Reviews", "Install addons"; player clocks "00:00:33" and
"-00:00:19" (negative-remaining). Detail meta "167 min", "2024", "8.4", "92%", "79".

---

## 2. PLAYER CHROME — conformance to P1-P11

Reference player = top bar + bottom bar over the video. Geometry from theme §12.

- P1 auto-hide + gradient scrim. Reference: top bar is a top-down gradient
  `linear-gradient(180deg, rgba(0,0,0,.7), transparent)`, height 7rem (theme §12:2749-2752);
  bottom bar a bottom-up gradient `linear-gradient(0deg, rgba(0,0,0,.85), rgba(0,0,0,.5) 45%,
  transparent)`, padding 5rem gutter 1.4rem (theme §12:2798-2801). Chrome hides on idle
  (Stremio behaviour). CONFORM: v2 adopts both gradients as --scrim-top/--scrim-bottom.
- P2 transport hierarchy. Reference: bottom bar = seek row on top, then a button row; left
  cluster (play, replay-10, rewind, volume), CENTER title, right cluster (audio, subtitles,
  settings, party, share, pip, cast, quality, cc, more) (screenshots/player.jpg; theme
  §12:2860-2868 button row gap .35rem). NOT a centered play cluster — it is a spread layout
  with the title centered. CONFORM: v2 centers a play cluster (Netflix-class) but keeps the
  reference's left/right utility split; title moves to the bottom bar (reference moves title
  to bottom when plugin on, theme §12:2792-2795).
- P3 time typography. Reference: left elapsed "00:00:33", right remaining "-00:00:19"
  (NEGATIVE convention), both 0.95rem / weight 600 / `font-variant-numeric: tabular-nums`
  (theme §12:2808-2814; screenshots/player.jpg). CONFORM: v2 adopts tabular-nums + the
  negative-remaining convention; --t-clock token.
- P4 scrub UX. Reference: seek container height 2.25rem gap 1rem (theme §12:2803-2806);
  track rgba(255,255,255,.25) radius 999, track-before .45, track-after accent, thumb accent
  16px (theme §12:2821-2844); track thickens + thumb scales 1.15 on hover/focus via
  --dx-seek-hot (theme §12:2841-2858). Seek-bar PREVIEW thumbnails on hover (plugin
  seekPreviews plugin:116,258; theme §21:4629; screenshots/preview.webp). Buffered range is
  the lighter segment (screenshots/player.jpg). CONFORM: v2 adds buffered underlay
  (--track-buffered) + hover preview bubble + hot-state thumb scale.
- P5 title overlay. Reference: player title 1.15rem/600 in --dx-text-2 (theme §12:2786-2790),
  centered in the bottom bar; top bar is just a back arrow (theme §12:2742). CONFORM: v2
  titlecard over scrim; back arrow top-left.
- P6 skip-intro / next-up. Reference: skip buttons (plugin:3,59) and NEXT EPISODE card
  (theme §21:4629). CONFORM: v2 skip-intro sc-chip + next-up card.
- P7 settings sheet. Reference: gear opens panels (audio/subtitle/quality) in the bottom bar
  + picture panel (plugin). CONFORM: v2 reuses sc-modal for one settings sheet.
- P8 phone gesture layer. Reference: not evidenced in web screenshots; TV remote covers TV.
  DEVIATION: v2 keeps its own gesture layer (P8) — the reference does not define one.
- P9 D-pad / remote. Reference tv/ app + tv-remote.webp show a leanback focus model with a
  visible focus ring on player buttons (theme §12:2767-2770 scale on focus-visible).
  CONFORM: v2 one focus manager, three tiers (user decision); OK/Back map.
- P10 motion. Reference: button scale 0.2s ease-out (theme §12:2764), thumb 0.15s
  (theme §12:2837). CONFORM: v2 maps to --motion-fast/--ease-arrive; chrome enter/exit at
  --motion-med (MOTION-SPEC §6).
- P11 honest status. Reference: shows NO honest status (it hides waits). DEVIATION (binding):
  v2 keeps its hub-optional honesty lines, placed in a designed status rail, never floating.

---

## 3. HOME + DETAIL — conformance to H1-H4

- H2 billboard. Reference left overlay block: eyebrow line, big LETTERSPACED title, meta
  chips row (rating, year, runtime, genre chips), synopsis paragraph, filled "Play" +
  outlined "More Info" (screenshots/home.jpg; theme §6:893+). Hero auto-advances on a
  --dx-hero-interval 9s timer with a progress bar (theme §6:1183-1190). CONFORM: v2 billboard
  adopts left overlay block + logo wordmark over backdrop (quality bar rr_hero_logos_final.png).
- H1 rail cards. Reference: rating badge top-left of each card, "See All" link right of the
  row, hover chevron on the row edge, preview card on hover (theme §5:568, §7:1265;
  screenshots/home.jpg, hover.webp). CONFORM: v2 sc-card already has caption-below + progress
  underline; add rating badge + See All + hover chevron.
- H4 detail. Reference: left meta column (letterspaced title, meta row, GENRES chips, CAST
  chips, DIRECTORS chip, synopsis, Trailer/Reviews/watchlist buttons) + right streams panel
  (screenshots/detail.jpg; theme §8:1859). CONFORM: v2 detail adopts meta column + streams
  panel; cast row as chips.
- H3 logo-vs-poster. Reference uses letterspaced wordmark titles in hero/detail and plain
  posters in rails (screenshots). CONFORM: v2 logo wordmark hero only.

---

## 4. CONFORMANCE MAP TABLE

| Reference pattern | v2 target (file:line) | Token growth | Deviation note |
|---|---|---|---|
| P1 top/bottom gradient scrim (theme §12:2749,2798) | shell-web/screens/player.js (chrome root) | --scrim-top, --scrim-bottom | none |
| P2 spread transport + centered title (theme §12:2860; player.js:158-184) | player.js controls row | --player-bar-h | v2 centers play cluster (ref spreads) |
| P3 tabular clocks + negative remaining (theme §12:2808; player.js:153) | player.js time spans | --t-clock | v2 keeps honest status; ref hides waits |
| P4 buffered + preview + hot thumb (theme §12:2821-2858; §21) | player.js seek row | --track-buffered | none |
| P5 title over scrim (theme §12:2786) | player.js stage | (reuse --t-title) | none |
| P6 skip-intro + next-episode (plugin:3,59; theme §21) | player.js | (reuse sc-chip) | none |
| P7 settings sheet (plugin panels) | player.js + design-kit sc-modal | (reuse sc-modal) | none |
| P8 gesture layer | player.js | (none) | ref has none; v2 keeps its own |
| P9 D-pad focus (tv/app; theme §12:2767) | player.js + ring manager | (reuse --focus-ring) | one manager, three tiers |
| P10 motion (theme §12:2764,2837) | motion.js | (reuse MOTION-SPEC) | none |
| P11 honest status rail | player.js:121-137 | (reuse --panel-scrim) | v2 keeps honesty; ref hides |
| H2 billboard left overlay (theme §6:893; home.jpg) | shell-web/screens/home.js | (reuse tokens) | v2 logo wordmark |
| H1 rail badge/See All/chevron (theme §5,§7; home.jpg) | design-kit components.css sc-card | (reuse --chip-bg) | none |
| H4 detail meta column + streams (theme §8; detail.jpg) | shell-web/screens/detail.js | (reuse tokens) | none |

---

## 5. PROOF SET (reference screenshot → v2 proof shot)

- screenshots/home.jpg → v2 home desktop 1440x900 (billboard + rails).
- screenshots/detail.jpg → v2 detail desktop 1440x900.
- screenshots/player.jpg → v2 player desktop 1440x900 (chrome visible).
- screenshots/tv-player.jpg + tv-remote.webp → v2 player desktop focus-ring proof.
- screenshots/hover.webp + preview.webp → v2 rail hover + seek preview (desktop).
- phone tier: v2 home/player 390x844 --touch (no direct ref phone shot; use home.jpg layout).
- streaming honesty chain: v2 player 390x844 walk on a --lag 2500 mock hub (slow seat +
  throttled wire); the state word must pass Negotiating -> Buffering -> Stalled -> Playing
  while the honest narrative line tracks each phase (r216 proof, plates at repo root).
- reduced-motion: v2 player 390x844 --reduced (stillness degrade; r216 proved: 8 running
  animations normal vs 0 under the flag).

---

## 6. REBUILD ORDER (confirmed, user decisions folded in)

PLAYER CHROME FIRST, then home+detail cascade in the same visual language (not
whole-app-at-once). Remote-first across ALL tiers: one focus manager governs desktop,
phone and TV; OK/Back + focus order defined once. Order starts from D-pad-legible player
patterns: P9 + P2 + P3 + P11, then P1 + P5, then P4 + P7, then P6 + P8. P10 rides along
(motion.js). H2-H4 cascade after the player. (Restated from V2-PLAYER-DESIGN-REF.md §3.)

Gates passed: CJK zero; banned terms zero; name-hygiene zero (see method note).