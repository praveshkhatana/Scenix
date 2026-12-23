# Parity map: Scenix v2 <- DXBI reference

Reference source of truth: `D:\tmp\refapp-ui` (GPL-3.0). Pixels: `screenshots/*.jpg|webp`.
Styles: `dxbi.theme.css` (v2.17.0, 5352 lines). Behavior: `dxbi.plugin.js` (18243 lines).

RULE (owner pivot, round 159): where this doc maps a surface, COPY the reference - do not
invent. A deliberate deviation is allowed only when written here with a reason. Line numbers
are into `dxbi.theme.css` unless stated.

| Surface | dxbi source | v2 owner | Status |
| --- | --- | --- | --- |
| Row header title size/tracking | theme 452-456 clamp(1.05rem,1.25vw,1.45rem) w700 ls -.005em | tokens.css `--t-row-title`, components.css `.sc-rail__title` | DONE r159 |
| Column ladder per width tier | theme 88-95 (8/7/6/5/4 cols; wide 5.4..2.6; phone portrait 2.7/1.6) | tokens.css `--sc-cols` / `--sc-wide-cols` ladder | DONE r159 |
| Track = snap row of equal boxes, no gaps, edge mask fade | theme 505-554 | components.css `.sc-rail__track` + child basis rules | DONE r159 |
| See-all slide-in on row hot | theme 470-500 (`--dx-row-hot`) | shell.css `.sc-rail__seeall` + `--sc-row-hot` trigger | DONE r159 |
| Poster card radius 8px | theme 577 `--dx-radius` | tokens.css `--r-card` | DONE r159 (was 14px) |
| Card hover lift -4px scale 1.035 + 2px white ring + deep shadow | theme 581, 596-599 | components.css hover block | DONE r159 |
| Photo zoom 4% under hover, slower than card | theme 652-658 | components.css `.sc-card__img` transition | DONE r159 |
| Press shrink 3% | theme 640-646 | components.css `sc-card:active` | DONE r159 |
| Score chip top-left (blurred plate, yellow IMDb tick) | theme 1344-1374 `.dx-badge` | sc-card.js `rating` setter + components.css `.sc-card__badge` | DONE r159 |
| Shelf rows are portrait posters (not 16:9 boxes) | theme 505-554 + 576-583 | home.js `makeCard` default shape | DONE r159 - OVERRIDES wave-17 landscape rows per owner pivot |
| Wide continue rail keeps landscape stills | theme wide-cols basis | home.js `opts.land` + land flex-basis rule | DONE r159 |
| Phone nav keeps icon link row | ref home.jpg phone chrome; probe r159 showed dead space | app.js buildNav Home icon + shell.css <=760 block | DONE r159 |
| Captions below cards (never on photo) | DEVIATION: dxbi titles ride under cards too (theme 660-690 quiet line) - same idea, v2 keeps two-line clamp | components.css `.sc-card__caption` | KEPT (close enough, documented) |
| Billboard hero + synopsis + progress ticks | theme 893-1264 (SECTION 6, not yet read in full) | screens/home.js billboard + shell.css | TODO wave-2 |
| Hover preview card (large flyout) | theme 1449-1858 (`.dx-preview`, not yet read) | v2 has in-card overlay instead | TODO wave-2 - structural deviation, discuss before porting |
| Detail page | theme 1859-2224 (SECTION 8) | screens/detail.js | TODO wave-3 |
| Discover/library/search/calendar | theme 2225-2391 (SECTION 9) | screens/browse.js etc. | TODO wave-3 |
| Addons/settings panels | theme 2392-2638 (SECTION 10) | settings screen | TODO wave-3 |
| Popups/modals/tooltip | theme 2639-2738 (SECTION 11) | modal owners | TODO |
| Player + seek bar + next episode | theme 2739-3486, 4334-4759 (SECTIONS 12, 20, 21) | screens/player.js | TODO wave-4 |
| Top nav bar layout | theme 156-436 (SECTION 3, not yet read in full) | app.js buildNav + shell.css | PARTIAL (phone fix r159); full audit TODO |
| Tokens/colors/type scale | theme 24-97 (SECTION 1) | tokens.css | PARTIAL (accent #e50914 already matched; bg/surface audit TODO) |

## Deviations log
- r159: card caption stays BELOW the art (dxbi also puts titles under cards; v2 adds a meta
  line - kept, it carries year/duration facts the reference shows only in previews).
- r159: photo-zoom duration uses shell motion tokens with a 600ms fallback instead of a new
  token; visually identical to dxbi's .6s ease-out.
- r159: track top padding raised 6px -> 12px so the new edge mask box still contains the
  hover lift (dxbi solves the same with its .9rem track padding).

## Unread reference sections (read before porting each surface)
theme.css: SECTION 3 nav 156-436, SECTION 6 billboard 893-1264, SECTION 7 preview 1449-1858,
SECTION 8 detail 1859-2224, SECTION 9 discover 2225-2391, SECTION 12 player 2739-3486,
SECTION 20-21 seek 4334-4759. dxbi.plugin.js behavior for previews/badges not yet mined.

## Verification r159 (webshot vs screenshots/home.jpg)
- Desktop 1886x983 DPR1: `--sc-cols` resolves 7; first shelf row child basis 14.29% (=100/7);
  poster art width 240px inside 248px column (5px*scale inline padding each side);
  row title 23.15px with -0.116px tracking; edge mask-image present on every track;
  radius 6.56px = 8px * scale token. Shots: r159-v2-home-desk.png, r159-v2-rows-desk.png.
- Phone 390x844 touch: nav scrollWidth == clientWidth (no overflow), icon link row visible
  (display flex, labels hidden), columns resolve 2.7, basis 37.04% (=100/2.7); continue rail
  stays land at 1.6 wide-cols. Shots: r159-v2-home-phone.png, r159-v2-rows-phone.png.
- IMDb chip renders on rated items both tiers ("IMDb7.5" style plate, yellow tick);
  rank numeral rides top-10 rails; captions sit below art on both tiers.
- Harness note: card art uses loading=lazy, so a shot taken <1s after scrollIntoView can
  catch the stage-light gradient before decode. naturalWidth 300 / complete true after a
  5s settle (r159-v2-phone-probe.png). Not a product bug; keep settle waits in stepfiles.
- Still open vs ref after this wave: billboard hero block (synopsis + progress ticks),
  hub rails carry no see-all control (home shows header notes instead), chip strip chrome.

## Scratch rebuild ledger (r160 onward, owner directive 2026-12-21)
Owner pivot: no more surface-by-surface patching of legacy blocks. Every screen's
presentation layer gets rebuilt from scratch against dxbi source, section first.
- home billboard: DONE r160 - rebuilt off dxbi.plugin.js:1233-1323 + theme section 6
  (893-1264): slide stack with crossfade + ken-burns, three-layer shade, content
  column geometry, clamp title, imdb/pill/genres meta, synopsis clamp, focus-visible
  button flip, progress ticks, rotation over up to six candidates (plugin 1187 cap).
- home chip rail: RETIRED here - the reference home has no chip strip; shelves and
  cards stay as ported in r159.
- palette: tokens.css now carries dxbi hues verbatim (--bg #0b0b0d, ink scale,
  translucent --line, match #46d369); unpported screens repaint closer to ref too.
  Blast radius = every surface reading those tokens, which is the point of a
  root-level fix.
- detail (section 8, 1859-2224): TODO next. discover/library/search (9): TODO.
  addons/settings (10): TODO. popups/modals (11): TODO. player (12) + seek (20-21): TODO.
  nav full audit (3): TODO. preview flyout (7): TODO, structural deviation to discuss.
- r160 gate-stick RCA: route/home instrumentation (temporary, removed before commit)
  showed post-profile renders stalling on the serial hub queue - probe (3s cap) then
  rows GET (4s cap) piling behind each other across two stacked renders. Root fix sits
  in the consumer: home.js races the rows GET against a 2500ms paint budget; a miss
  paints the fixture shelf labelled by the new HOME_SOURCE_SLOW string (owner
  hub-source.js), and the same rows promise, resolved late, swaps the shelf through a
  same-hash navigate. hub-port stays the truth owner; no timeout moved there.
- r160 full-bleed fix: .sc-billboard carried width:100% next to negative side margins;
  the percentage resolved against the padded content box, so the margins only slid the
  stage left and stranded a gutter-wide dark band on the right. Width dropped - auto
  width consumes the margins and reaches both viewport edges. Verified 0..viewport at
  1886x983.
- r160 verification shots: r160-desk.png (hero 727px = 82vh @ 886 viewport, six slides
  and dots, kicker/meta/clamped synopsis/actions, source line inside hero),
  r160-phone.png (390x844 touch, rails under the hero), r160-detail.png (t07 repaints
  on the new palette; unknown ids still get the honest miss screen).
- Tooling gain committed with this wave: scripts/webshot.mjs forwards page console calls
  and uncaught exceptions into the runner log, which is what made the stall above
  readable in one run.
- detail (section 8): DONE r161 - rebuilt off dxbi.theme.css section 8 (1859-2224) and
  dxbi.plugin.js detail builder. The stage is now a full-bleed backdrop band: hero art
  layer keeps the morph contract with app.js/motion.js (slot, hue vars, attachArt chain),
  ref shade verbatim over it, glass round Back at top-left, preview column pinned
  bottom-left (one h1, duration/year labels, IMDb pill, rating pill behind
  feature('detailRating'), genres microline, synopsis, wide Play + round About), and the
  streams panel glass card on the right with .sc-streamref rows (name + quality chip +
  pre-wrap audio facts). More-like-this rail, cast/trailer extras and the source line sit
  BELOW the stage; the r160 bug where the rail painted above the hero is gone.
  Loud deviations: (a) the old inline Source facts panel is RETIRED from the page and its
  four factRows fold into the About modal, which also carries the manifest/note prose;
  (b) Back moved out of the actions row into the stage-top glass circle (history.back()
  when there is history, else #/home); (c) About became a round icon button, the text
  .sc-detail__about control is gone; (d) the wave-17 morph headline retires invisible -
  .sc-detail__hero-title rule deleted and the migrated card title set display:none inside
  the slot, so exactly one headline remains (the preview h1); (e) three keyframes added
  (sc-dx-fade/rise/slide-in) for img fade, copy rise and panel slide; (f) helpers metaSpan
  removed and audioChips replaced by audioLines feeding the streamref desc; (g) source
  line moved to the very bottom of the page; (h) Play keeps the shell accent fill instead
  of the ref white pill - system consistency call; (i) old .sc-streams/.sc-audio* CSS
  removed with their markup. Verification: r161-detail-desk.png (stage + panel + actions),
  r161-detail-modal.png (facts inside modal), r161-detail-below4.png (rail/cast/trailer
  under the stage), r161-detail-phone.png (390x844 stacked column, panel full width).
- r161 verification note: the app shell has two scroll containers (.sc-main inner and the
  document); window.scrollTo caps near 164px on tall screens while .sc-main keeps its own
  scrollHeight, so below-fold shots need scrollIntoView on the target section. Pre-existing
  shell behaviour, not introduced by section 8; flagged here because it burned three probe
  rounds before elementFromPoint named the real scroller.
- detail backlog untouched by this wave: logo skipped (always h1), crew duplicate lives in
  addons.js, castFaces absent for tt1375666.
- search (section 9): DONE r161 - rebuilt off the dxbi search plugin/css. Evidence
  r161-search-desk.png (sha 92A668E4...) and r161-search-phone.png. Deviations kept on
  purpose: page gutters retained, empty-state panel retained, 16:9 card aspect retained
  (sheet posters are 2:3 on the mobile grid - revisit in the mobile rework round), column
  gap .6rem intentional, chip backgrounds stay translucent glass.
- OWNER RULING r162: the supplied ecosystem sheet
  (design-32a286f7-f172-454f-9907-215ce0d172ff.html) is the PRIMARY layout reference, not
  just a palette source. Earlier rounds treated it as palette-only and that was wrong:
  layout adoption now runs screen by screen in sheet order - 01 TV profile gate, 02 TV home
  dashboard + nav, 03 desktop detail, 04 settings, then the two mobile frames. Sheet tokens
  applied this round: bg #0d0b20, surface #181726, gradient linear-gradient(9deg,#1155d9,
  #7b5bf5), accent violet #7b5bf5 (Netflix red retired), lime #6dbb00 semantic, Plus Jakarta
  Sans stack, 12px card radius, .4px body tracking, 8px white-alpha scrollbar, tv-focus-ring
  pattern. surface2/surface3 are invented harmonic lifts (the sheet defines no third tier)
  and are labelled as such in tokens.css comments. CTAs stay flat violet until the dedicated
  gradient-CTA round.
- Focus ring root fix r162: the phantom rounded band over the nav (desk and phone) was
  div.sc-focus-ring resting at stale coordinates. design-kit/focus.js placed the ring once
  on focus and resynced only on scroll/resize; web-font swap and async row insertion moved
  the target ~79px afterwards with no event. Root-level fix inside the owning module: a
  per-frame tracker compares rectOf(current) against the placed geometry while the ring is
  on and re-places on a real delta (loop idles when hidden), plus a document.fonts.ready
  nudge. motion.css additionally retires the UA :focus-visible outline app-wide because the
  ring element is the single indicator - inputs were drawing a duplicate box. Verification:
  r162-ring-fix-desk.png and r162-ring-fix-phone.png show the ring hugging the search field
  with no stray band; bisect probes r162-ring-bisect*.png documented the failed guesses.
- NCI note: probe attempts against the Scenix roots still answer 404 "repo root not
  registered"; targeted reads used instead, per board row 5074 workaround.
- gate (sheet screen 01): DONE r163 - first screen of the layout-adoption queue. Rebuilt
  as the sheet's left-aligned poster column: brand lockup pinned top-left (reuses the nav's
  brand classes so the wordmark keeps one stylesheet voice), "Who's watching?" over the
  shelf, 192px-scaled rounded-square swatch tiles at 40px gap with names beneath. The
  remembered profile carries the sheet's selection treatment - 4px white border, violet
  bloom, full opacity - while siblings sit at opacity-50 and brighten on hover/focus with a
  white-alpha border; kids profiles get the lime corner chip. Deviations, logged per the
  owner rule: (a) the sheet's dashed add-profile tile and trailing "Manage Profiles" pill
  are SKIPPED - no profile-create or manage route backs them yet, and dead controls would
  lie; (b) the privacy-note line stays under the heading (the sheet has none); (c) the old
  centered stage-light radial is gone for the sheet's flat field; (d) the shell nav retires
  while the gate owns the screen (body:has(.sc-gate)) because it printed a second copy of
  the lockup, and the gate's chrome offset goes with it. Verification: r163-gate-desk.png
  (dim tier composition), r163-gate-active-desk.png (Isha active, reached through the
  switch-profile chip so the data-active wiring is proven end to end), r163-gate-phone.png
  (tiles wrap 2+1, heading legible). Behaviour note, pre-existing: a cold boot with a saved
  profile restores silently and never paints the gate, so the active tier shows up via the
  switch chip or a cleared store; left untouched this round.
- screen 02 (sheet home dashboard + nav): DONE r165 - rebased off sheet lines
  163-299. Nav: brand is the gradient tile plus play glyph only (the SCENIX
  wordmark retires from the bar; the gate lockup keeps its own voice); links
  sit white/60 medium with the active underline attached at bottom-4 violet;
  the right cluster is exactly bare search, gear and an indigo-initial avatar
  per sheet L186 - bell and hub badge retire along with their dead CSS (the
  .sc-hub-badge rules and the phone dot-collapse come out), and the duplicate
  left search-row anchor retires so search lives exactly once. Billboard:
  full-bleed under the fixed nav through a .sc-screen:has(.sc-billboard)
  padding-top opt-out; height 65svh with a 600px floor token; two stacked
  veils (right fade plus top fade) replace the single shade; the copy column
  anchors bottom-left at gutter width with a 672px cap; a lime cinema chip
  joins one plain dim fact line (kind, year, runtime) while the meta strip and
  IMDb plate retire; the title is text-7xl bold with no shadow and no clamp;
  the synopsis keeps its three-line clamp, short-stage drop and phone hide at
  t-nav/1.625/87%; pills take sheet px-12 py-4 and px-10 py-4 with gap-4 and
  an aria-pressed glass deepen; dots ride the content-bottom baseline. Shelf
  zone: rails own the single -mt-8 hero pull (the billboard margin carries only
  the side bleed), shelf-gap 48 spacing plus a closing pad; the source line
  joins the rails column as its first child at margin 0 and ink3; continue-rail
  captions scope to the sheet voice (medium title, 14px white/40 meta, 4px
  progress bar), verified painting in light DOM. Tokens added: --cluster-gap,
  --icon-xl, --tile-nav, --r-tile, --avatar-nav, --avatar-fill, --t-bill-title,
  --t-cinema, --mb-stack, --mb-actions, --pill-x, --pill-y, --pill-x-alt,
  --action-gap, --shelf-gap, --content-max, --content-bottom; the gutter moves
  72 to 64 globally (sheet px-16), rippling into every screen's side padding -
  logged as intended blast radius. Deviations kept on purpose: (a) bell and
  badge dropped, hub truth rides the source line; (b) the nav swatch avatar
  loses to the sheet's indigo-initial fill; (c) route labels stay
  Home/Browse/My list; (d) the page keeps scrolling where the sheet clips;
  (e) poster rails survive alongside the landscape cards; (f) rotation, dots
  and keyboard paging survive beyond the sheet; (g) the syncNavSolid scroll
  toggle stays labelled interim chrome; (h) see-all and the more-columns grid
  survive beyond the sheet; (i) below 640px the dots hide and the title steps
  to 40px because the sheet says nothing about phones; (j) gate Add-Profile
  and Manage Profiles still wait on real routes (sheet L150-158 wants them).
  Verification: r165-home-desk.png and r165-home-phone.png; the desk shot is
  byte-stable (sha 270F144E...) across the pull-owner cleanup re-shoot.
  Process notes: summary-era "verbatim" claims for the shell.css L323-476
  region and the source-line block proved stale twice this round, so every
  edit re-reads its region from disk first; stale old_strings fail safe and
  cost nothing. webshot CLI shape reconfirmed: positional url plus
  --stepfile/--out; wrong flags produce the Edge NTP signature.

- screen 03 (sheet detail page + rail shell): DONE r166 - rebased off sheet
  L265-385 onto #/detail/: a permanent left rail replaces the top nav on this
  route (brand tile + house/browse/star/search stops, gear pinned bottom, no
  active state); full-bleed hero art band with bg-top cover, gradient veil to
  #0D0B20, title block plus metarow (amber star match, year, runtime, UA chip,
  FHD techchip) over actions Play Movie / Add to Library / info; two-column
  body: synopsis + Top Cast initials swatches on --avatar-fill + More like
  this poster-shelf sc-rail, side column glass panels (Genres chips,
  Available On quality tiles, Streams mock list with audio lines), trailer
  slot honest copy "Trailer preview (mock)", footer chrome. Feature flags
  detailRating and detailCast defined and verified firing. Verification:
  r166-detail-desk.png (black top band gone after the selector fix),
  r166-detail-desk-below.png, r166-detail-phone.png (insurance-level until
  the mobile round); home regression holds - r166-home-desk.png hash delta vs
  the r165 baseline is hub warm/cold copy variance only, layout invariant
  intact; the gate renders correctly post-refactor (an accidental capture
  doubles as proof). Deviations kept on purpose: (a) the glass back button and
  history.back are removed - the rail house stop replaces it and browser back
  still works; (b) top nav/search/avatar/profile-chip retire on this route via
  the nav-hide class; (c) the similar shelf keeps the sc-rail voice
  ("More like this") where the sheet draws a flat row; (d) a Streams panel is
  added beyond the sheet (W6 audio honesty, static de-clamped side card, rows
  re-stacked for the narrow column); (e) mock items carry no
  director/hdr/atmos fields so Available On paints the quality band only;
  (f) cast shows initials swatches because the data is names-only; (g) the
  info button is kept beyond the sheet's two buttons; (h) the label reads
  "Play Movie"; (i) rating repaints the bordered pill into a plain metarow
  span with a filled amber star (path fill currentColor trick); (j) app.js
  bell/caret dead glyphs dropped and the brand tile deduped into icons.js
  icon play; (k) the rail has no active state on purpose; (l) the rail brand
  tile duplicates the home stop; (m) the fourth rail stop is SEARCH, not the
  sheet puzzle/addons glyph; (n) icons.js (75 lines) is the sole owner of
  every drawn shell glyph - app.js navIcon/ICON_PATHS deleted; (o) CSS
  dead-rule purge with in-file tombstones (content/preview/top/back/inforow/
  label/imdb/pill/genres/desc/cast/chips/chip/extra/wave-8 slots/3-layer veil/
  old stage sizing, genres+desc rules, phone-tier detail rules,
  sc-dx-slide-in keyframe); (p) feature flags detailRating/detailCast defined
  and verified; (q) phone tier stays insurance-level until the mobile round;
  (r) selector pitfall fixed: motion.js hangs .sc-screen on the route root
  itself so ".sc-screen:has(.sc-detail)" could never match the self-dual
  element - a compound ".sc-screen.sc-detail" rule was added beside it and
  the black top band died; (s) similar-shelf cards forced to poster shape per
  the sheet aspect-2/3; (t) like-card lazy imgs flash gradient stage-light
  while the picsum fetch is pending - timing, not a bug, waits must exceed
  the network; (u) home scroll probe: .sc-main is the scroller on detail but
  on home the scrollTop assignment only sticks after content settles (gate
  click race), so scroll asserts must echo scrollTop in the same eval; (v)
  cosmetic artifact logged: the first like-card title "The Quiet Frequency"
  paints its first line dim/clipped under the fractional --s scale (fs
  16.38px) in narrow poster boxes - the DOM probe proves clamp-2 geometry is
  correct (box 39px, scrollHeight 40) and both home shelves and the ellipsis
  path render clean, so this is classified a raster-level blemish, backlog
  candidate (standard line-clamp property or integer font steps), not
  blocking. Process notes: :has() never matches the subject element -
  class-on-self needs compound forms; consecutive webshot runs need an
  inter-run sleep or the second run reports no debuggable page; hub cold/warm
  flips copy on both home and detail, so hash deltas alone never prove
  layout; summary-era claims proved stale again this round, every edit region
  re-read from disk first.

- screen 04 (sheet 04 settings, design html L386-500): DONE r168 - REVERSED to
  sheet-literal after owner ruling "har screen ka showcase exactly ese chaiye":
  my r167 seven-stop honesty mapping (Playback/Storage/Hub/etc.) is dead; the
  sidebar is now the sheet's six stops verbatim - Streaming (tower glyph,
  ACTIVE on arrival), Player (play-circle), Addons (puzzle), Account (user),
  Subtitles (text-aa), About (info) - idle text-white/40, active #7B5BF5
  semibold, 20px glyphs, w-72 sticky surface panel, p-40. Streaming pane is
  word-for-word L426-483: "Streaming Settings" h2, Hardware Acceleration toggle
  ON ("Uses your GPU for faster video decoding."), Torrent Profile select
  (Ultra Fast / Fast (Default) selected / Soft), Cache Size block with violet
  "10 GB" value and SPACED scale labels (No Cache / 5 GB / 10 GB / Infinite),
  Community Addons toggle OFF; then the L485-488 footer mt-20 pt-10 border-t
  with gradient Save Changes pill + ghost Discard, restored and made REAL via
  a draft object: controls mutate the draft, Save commits prefs plus the addon
  manifest form through normalizeConfig/setConfig, Discard restores the mount
  snapshot; eval proof true->false then discard->true. Real features that had
  no sheet stop were remapped INTO the six: autoplay + audio lang under
  Player, the manifest config form + Manage sources under Addons, profile
  switch/manage/add under Account, subtitle lang under Subtitles, and under
  About the wave-13 version line, the five theme packs with token dots, the
  registered-addons names line, the hub mode line and Probe again. LOUD
  additions beyond the sheet (owner-visible deviations): a fifth Streaming row
  "Mock cache / Clear cache" because the clear-cache action lost its home when
  Storage stopped being a stop; the cache sub-line extends the sheet sentence
  with "Stored, not yet enforced." (mock never evicts); the cache track is a
  live range input whose --fill paints 66% at 10 GB while the sheet's
  decorative div shows w-1/3 - silhouette kept, motion added. Rhythm corrected
  to the sheet space-y-12 = 48 between every pane block (r167's 24px base
  deleted), with 24/12 exceptions for form fields and theme rows so those
  stacks stay dense. Structure: new .sc-settings__body flex column owns the
  p-64 padding and holds panes + footer (padding moved off __pane), phone
  <=760 restacks to a horizontal scrolling nav strip (nav scrollWidth 503 vs
  330 visible) with body padding 28/24, and the cache value got nowrap after
  the phone shot showed "10 GB" wrapping. icons.js: tower / playCircle /
  textAa added, palette / hub / storage removed and tombstoned in the file
  comment. FRAME CHROME deliberately NOT cloned app-wide: the sheet's rounded
  device border is a window mock, not an app surface - offered to owner.
  Pending honest notes: hwAccel / torrentProfile / communityAddons now persist
  to prefs but no shell consumer reads them yet; phone parity is insurance
  level until the mobile reconciliation round; --settings-w remains an orphan
  token since r167 (discuss before delete). Process notes: app.js imports
  renderSettings as a NAMED export - a default-only rewrite dies with a page
  exception and blank panes, caught here; the settings route scrolls on
  document.scrollingElement, not .sc-main, so scroll asserts must target it;
  sheetToggle needed an immediate aria repaint inside its click handler or the
  draft flip stayed invisible until paintAll. Evidence:
  r168-settings-desk-stream/streamfoot/player/about.png and the phone pair.
- screen 01 (sheet 01 TV profile selection, design html L108-160): DONE r169 -
  the profile gate rebased to sheet-literal under the exact-match directive.
  The whole column now centers on one axis like L113: "Who's watching?" at
  text-5xl (48px) semibold with the sheet's mb-16 (64) over a centered flex-gap
  40 shelf; columns are flex-col gap-6 (24) carrying 192px rounded-[2rem]
  tiles, letters at text-7xl (72), names at text-2xl (24) medium, dim-to-full
  opacity on hover exactly as L129-148. Two inventory items were MISSING from
  our gate and are now real: the fourth Add Profile column (L150-155, dashed
  surface tile, plus glyph, routes #/add) and the Manage Profiles ghost pill
  (L158, mt-20 px-8 py-3 rounded-full border-white/20 text-white/60, inverts
  to white-on-ink hover, routes #/manage). LOUD removal under the clone
  directive: the lime corner Kids chip died - sheet L144-148 puts a smiley
  glyph INSIDE the kids tile instead of a letter, which says it louder than a
  corner tag; new stroked smiley path added to icons.js (house law keeps the
  family stroked even where the icon font fills it). Gate brand lockup moves
  to top-48/left-gutter per L114 with the L121 text-xl bold tracking-tight
  wordmark scoped to the gate only. The privacy note paragraph survives as a
  labelled deviation (sheet carries none) but now centers under the question.
  No background change was needed: tokens --bg is already the sheet frame's
  #0D0B20. Phone insurance: 128px tiles so the shelf wraps two-per-row
  centered at 390, manage pill steps down to 48/16. Frame chrome again
  deliberately not cloned (window-mock ruling from r168). Honest notes: with
  nothing remembered every column renders dim - correct per the sheet's own
  unselected styling, the remembered profile takes the white rim and violet
  bloom via [data-active]; tile swatches come from mock profile data, not the
  sheet's indigo/emerald/amber literals. Process note: a stepfile shot name
  reused across viewport runs silently overwrites - the desk png was clobbered
  by the phone run and had to be regenerated; verify PNG dimensions after any
  cross-viewport evidence round. Evidence: r169-gate-desk.png (1886x983) and
  r169-gate-phone.png (390x844); geometry eval proves align-items center,
  row center x == viewport half (943/943), four 175px tiles at --s scale,
  manage pill 180x45 below the row, add tile and kids svg present.- mobile showcase phase 1 (sheet 05 handheld frames, design html L494-656): chrome parity r170 -
  - phone top bar trims to brand + cast + avatar per sheet L507-515: the link row,
    search and gear buttons retire under 760px; a cast glyph joins icons.js (stroked
    slab + corner waves, family law even where the sheet font fills it) and answers
    with an honest no-device toast; the desktop bar keeps sheet 02 order untouched.
  - bottom tab bar added (app.js buildTabbar + shell.css phone block): four stops -
    Home, Search, Library (#/mylist), Settings - icon over a 10px bold label, active
    stop in accent violet, surface-80 blur and hairline top border per sheet L569-586;
    the bar hides on the player and the gate, and the shelf pads its tail while it
    owns the bottom edge. Desktop never shows it. A bookmarks glyph joins icons.js
    for the Library stop; house/search/gear reuse their existing strokes - the sheet
    fills the active house, the family stays stroked, labelled deviation.
  - evidence: r170-home-after.png shows the trimmed bar and lit Home stop; the
    player route probe returned tabbarHidden true with 4 items built. r170-player-
    mock.png captured the phone player in ?hub=off mock mode because the relay path
    earns a 403 from the hub on /play (copy origin hygiene) - logged, not chased.
  - queued r171: player phone frame alignment (immersive top row with Watching label
    and circle buttons, centre rewind/play/fast-forward cluster, bottom gradient with
    times + progress knob + Skip Intro pill row, home indicator bar) and the phone
    hero portrait restructure (sheet L520-531: 10/14 poster, overlaid TRENDING badge,
    big title, full-width white Watch Now). Frame chrome ruling stands: the 3rem
    radius + 8px border is window mock, not page furniture.

- mobile showcase pixel-parity r171/r172 -
  - Frame B silhouette now serves BOTH tiers (hub and mock): immersive 100dvh stage with nav/footer hidden on the player route <=760 only, corner circles plus home indicator, WATCHING eyebrow over a friendly centred title, blurred --sc-bed layer behind the contained art (hub fetches meta fire-and-forget; mock uses the fixture backdrop), solid triangle skip glyphs replace the arc pair on phone (icons.js rewTri/ffTri, one owner two tiers), seek reads as grey track with grad-brand fill and a 16px knob, clocks flank the edges, status pill rides above the clock row, and the seat line carries the sheet's quiet left-icon-pair information role.
  - Frame B deviations, logged loud: Skip Intro pill omitted because no intro-window metadata exists; utility duo stays mute plus fullscreen while the sheet draws speaker and corners-out; gear hides on phone because the corner dots open the same sheet; the mock tier still shows its session-state pill mid-frame (fixture-only chrome, hub proves the real placement); box imdb ids answer no-copy so the proof identity is pd:archive-ATripToTheMoon20Fps; the bed stays honestly dark when meta carries no backdrop.
  - Frame A handheld home rebuilt in CSS only: inset rounded hero slab with copy inside the art over a bottom fade, full-width white command band carrying the single sheet action while My Library folds away on phone, carousel dots hidden, rails lose arrows notes badges and meta lines, cards fixed at 192px with 16:9 art plus progress underline plus one label, icon-only 64px tab bar, brand tile takes grad-brand. Masses ride raw px because the sheet was authored at handheld width and the chrome scaler would undershoot its proportions.
  - serve.mjs relay strips Origin before forwarding /app/* and /healthz, the root fix for the CSRF 403 on play POSTs.
  - Open micro-deltas: billboard chip reads NOW STREAMING where the sheet says TRENDING, and rail headings keep sentence case where the sheet shows Title Case; both are content strings owned by the hub payload, not layout. Desktop tier untouched by every rule above.
- mobile showcase pixel-parity r172 (handheld home second pass) -
  - Sheet 05 re-read stop for stop: hero became a portrait 10/14 inset slab with the copy stack inside the art over a from-black/80 bottom veil and a badge-cinema sized lime chip; the tab bar regained its 10px bold labels under 24px icons at h-20 with the white/10 hairline top border; rails keep bare headings and single-label cards.
  - New Recommended for You section: home.js builds a two-column grid shelf for every tier from the moodboard hub row (first non-continue rail as fallback) and CSS shows it only at handheld width because the desktop sheets order shelves as rails instead. The sheet ships empty skeleton cells; we fill them from real posters, same precedent as hero art.
  - The billboard chip string now answers per viewport from its single owner in home.js: TRENDING on handheld where sheet 05 prints it, Now streaming on desktop where sheet 02 prints it.
  - Rail heading casing (Continue watching vs the sheet Title Case) stays owned by the hub payload on the box side, not patched in the shell.
- seek-from-mid honesty r165 -
  - Probe truth: passthrough hub answers carry no start= param, so the old
    wave-15.2 near-zero exemption swapped any aim under 30s onto a zero-based
    seat - forward 10s at 00:00 reset the clock to 00:00 under a line
    promising 00:10 (measured: hasStart false, currentTime 0).
  - Fix owner-level: new aimAt() in player.js - position aims (nudge +/-10,
    scrub input/change trailing timer) move the SEATED element first
    (currentTime = target - offsetSec), verify the landing after 400ms, and
    only a stream that refuses the local move falls back to reOpen(). An
    unseated stream (readyState < 1) still goes straight to the hub walk.
  - reOpen's offset blessing narrowed to position-only aims: needOffset =
    at > 0 and no audio/sub/audioMix opts. Track re-swaps proceed without
    start=; position swaps without it now refuse honestly instead of lying
    about the seat (the old 30s threshold exempted exactly the lossy case).
  - Dispose clears the aim verify timer with the rest of the screen state.
  - Proof: r165-after-fwd.png (fwd at seated 00:07 lands 00:19, src untouched,
    line 'Re-seated at 00:17.'); early-run probe showed the unseated fallback
    refusing with the honest no-offset line; r165-negotiating.png and
    r165-slow.png capture the cold-start narration under 60kbps throttle.
  - Measured deviation logged, not fixed: mock tier (?hub=off / mock ids)
    builds wave-8 chrome - no video/statusrail/titlecard/utils nodes at all
    (probe: all 'missing'), so its phone view is the centred column, not the
    sheet-B immersive frame. Unifying the two builders is the next parity step.
## - top10 prominence + rank numerals r166 -

Desktop bottom-right overlap backlog item CLOSED before this work: rects at 1280x800 on a seated hub player show pos y508-527 x42-89, dur y510-525 x1158-1204, scrub y511-525 x98-1149, utils y541-571 x1029-1204, rail y424-454 x42-234, btns y534-579 x550-696 - every pair vertically or horizontally separated (dur/utils carry a 16px gutter), so nothing overlaps; shot r166-desk-probe.png.

Hover preview verified already-wired: sc-card overlay carries `{pct}% match` plus the caption meta line (live payload read as `99% match | 1902 · 11m`), stays at opacity 0 idle under the hover:hover gate, and a forced-visible capture (r166-top10-hover.png) shows facts plus the play chip landing inside the art. No code change needed on that half.

The ranked shelf itself starved: the hub rows are profile-scoped, so `top10` honestly sent 1 of 1 on a day-one profile while discover carried 24 of 48. Owner fix in screens/home.js: a top10 rail under ten titles pads itself from the discover and justadded shelves it already renders, deduped by id, and the note says exactly what happened (`1 of your watched plus 9 recent adds stand in - the chart fills as you watch.`). A full chart row passes through untouched and the mock tier (ten ids of its own) never enters the branch. Proof: r166-top10-padded.png desktop, r166-top10-phone.png phone, both showing ten cards with the honest note.

Rank numerals were near-invisible: .sc-card__rank sat at calc(var(--t-h1) * .62) with a bare white stroke, which at desktop --s ~ .65 rendered a ~35px outline that vanished into light poster art. design-kit/components.css now sets calc(var(--t-h1) * .95) with a dark text-shadow halo behind the stroke; computed size measures 54.25px desktop and reads ~60px on phone (--s .72), clearly deliberate in both proof shots.

Logged-not-fixed: two consecutive webshot runs fell back to the mock home because the box /healthz answered inside a slow window (direct 2424ms against the 3000ms probe budget, 1177ms through the local proxy once warm). The existing single 6s re-probe recovers most windows; the margin stays thin. Probe timeout or a boot-time pre-probe is a candidate follow-up, deliberately untouched this round.
- first-frame honesty r167 -
  Telemetry behind it (sequential in-page /healthz fetches): 3002/abort, 3009/abort,
  3007/abort, then 2073/200, 121/200, 14/200; a five-concurrent burst finished in 65ms
  total. Cold-box healthz windows genuinely exceed the 3000ms probe budget, and
  renderHome bare-awaited that probe, so a dead or slow hub held the whole first
  paint for the full timeout.
  Root fixes (owners: screens/home.js renderHome for the race, hub-source.js for
  the strings):
  * PROBE_PAINT_MS = 1500 races ctx.hub.probe() with the same shape the rows budget
    already uses for getHome. A healthy hub answers inside the budget and paints
    straight through; only cold or dead hubs ship the standalone shelf early, wearing
    a fourth honest line, HOME_SOURCE_PROBING ("Asking the hub for rows - standalone
    shelf painted until it answers."), owned beside its siblings in hub-source.js.
  * Bounded episode correction: each cold episode earns at most one self-correcting
    re-render. First pass paints the in-flight line and hands the verdict to
    navigate('#/home') when the promise settles; a second pass stops racing and
    awaits the settlement it already owns, so a permanently dead hub terminates on
    the mock line instead of cycling probing -> rerender -> probing forever. Both
    flags reset on any terminal verdict paint, so every later cold episode re-earns
    its correction: probingRepainted (presence) and rowsSlowRepainted (rows).
  * Second honesty gap the same mechanism closed: SLOW_ROWS_MS (2500) loses the race
    before the endpoint timeout (getHome 4000) can answer, so a rows refusal landing
    in that gap left "Hub rows still arriving" standing forever on a shelf the hub
    had already given up on (observed stuck past 32s before the fix). The correction
    nav now fires on any settlement: late rows swap the shelf, a refusal swaps it to
    the mock line.
  * app.js sc-hub-status listener made symmetric: any present-flip, OFF->ON or
    ON->OFF, re-renders home while seated there; the old one-direction flippedOn
    check is gone. Boot behaviour unchanged.
  Verification:
  * ?hub=off paints the mock line immediately; the skipped-probe note path untouched.
  * Instant-refusal hub override: two renders, terminal mock line, stable through
    11s - the episode bound holds.
  * Temporary console diagnostics (removed before commit) decoded the full chain and
    caught the rows-gap lie directly in a timeline.
  * Final 28s-horizon run watched the whole honest cycle on the intermittently-cold
    dev box: SLOW(7.4s) -> PROBING(10.5s) -> MOCK(15.0s) -> SLOW(21.5s, hub returned
    through the re-probe flip) -> MOCK(28.1s). Every intermediate state truthful,
    renders bounded per episode, no loop.
  * Visual proof of the in-flight line under a 4000ms CDP latency throttle:
    r167-probe-line.png at repo root, captured 2.2s after the gate click while the
    probe was still flying.
  Logged, not fixed:
  * Box-side /app/v1/home exceeds its 4000ms budget even while /healthz answers in
    under 100ms - external box code, not in this repo; the shell stays honest about
    it meanwhile.
  * A second concurrent probe() call fires ~7ms after each render-time probe
    (pre-existing duplicate prober; the port dispatches one event per call - noisy
    on the status channel but harmless).
  * Boot-to-first-content runs 4-6s on this dev box (pre-existing, unrelated).
  Deliberately kept: PROBE_TIMEOUT_MS 3000, REPROBE_DELAY_MS 6000 single retry,
  SLOW_ROWS_MS 2500, getHome 4000.

## - player chrome unification r168 -
  Owner directive: one DOM for both tiers, phone silhouette frozen on the 32a286f7
  Frame B proof. Every change below is additive for the phone block or tier-scoped;
  new nodes emit on BOTH tiers and the opposing tier hides them.
  Unified this wave:
  * Utility row merged into ONE `.sc-player__utils` owner row: mute + subtitles in
    one group on the left, next-episode pill + fullscreen in the other on the right.
  * Next-episode pill is conditional: hidden whenever the item carries one episode
    or fewer (movies never advertise a next). Proven on t03 (hidden) and t01 (shown).
  * Clocks unified under the same `.sc-player__clock` selectors on both tiers.
    PHONE-MOCK DELTA versus the r170 proof: the phone now wears the flanking
    elapsed/total clocks the hub already had; accepted deliberately so the two
    tiers share one truth instead of two near-copies.
  DELETIONS (loud, owner-approved direction):
  * `.sc-player__vol` volume slider RETIRED APP-WIDE. Mute is the only audio door
    now; the slider owned no behavior the mute button plus the subtitle sheet did
    not already cover. CSS, JS writer and markup all removed in the same commit.
  * `.util--settings` class deleted; the settings gear moved to the top bar.
  * Mock combined-clock span deleted; phone time-span rule deleted.
  Verification: r168-mock-desktop.png, r168-mock-phone.png, r168-hub-phone.png.

## - desktop player rebase onto the 2cd0c962 frame r173 -
  Owner ruling: the desktop player master is design-2cd0c962 ("Stremio X"), its
  #screen-player section IS the target. Phone tier STAYS on Frame B; nothing here
  rebases it. Mechanism: ONE source-of-truth restyle block `@media (min-width:
  761px)` written AFTER the phone homebar block so source order wins without
  touching a single phone rule; every desktop-only node is hidden on phone inside
  that same discipline.
  What the desktop frame now carries, from the sheet:
  * Top bar: circular back stop left, centered bold title + white/60 meta pair,
    gear + info stops right.
  * Centered title card retires the repo brand tile and scrim title at this tier.
  * Full-bleed grade wash (to-black / transparent / to-black/60) replaces scrims.
  * Transport column: arc-side buttons around an 80px brand-gradient disc,
    max-w-5xl seek row with tabular clocks and a lime (--sc-played) fill plus a
    knob wearing `sc-knob-pulse` (keyframes + reduced-motion guard live OUTSIDE
    the media block), utility corners with the NEXT EPISODE pill.
  Deviations from the sheet literal, all deliberate:
  * Side transport glyphs stay the repo's arc arrows; no new rewind-10/ff-10 art.
  * Disc gradient rides the house `--grad-brand` token (9deg) instead of the
    sheet's 135deg literal; the token owns one gradient for the whole shell.
  * Info stop maps to #/detail, the sheet leaves it decorative.
  * Next-pill conditional retained from r168 (hidden at one episode or fewer).
  * Desktop seek fill is LIME per sheet; phone keeps the brand gradient fill
    (Frame B proof). One owner (`paintSeekFill`) reports one percentage; the two
    tiers paint it differently.
  * Extras the sheet never had, kept as honest diagnostics and ordered into a
    fourth footer row: audios/fact/seat/note lines; status rail moves to top-left
    under the top bar; the status chip parks under the title card as a caption.
  * Gear sits in the TOP BAR here (it sat in utils on phone until r172 deleted
    that class); subtitles toggle added beside mute on both tiers.
  * Desktop raw px ride the house `--s` scale like every other screen, so chrome
    reads proportionally smaller than the sheet's literal pixels at 1280w.
    Accepted: house chrome consistency outranks pixel-literal cloning.
  * Grade wash does NOT fade on idle (sheet-faithful); only chrome fades.
  * Brand tile + stage glyph watermark + app nav header retire on desktop: the
    sheet frame owns all three pieces of ground. Nav hide follows the house
    `body:has(.sc-player)` pattern already used by gate/detail.
  Found by shots this wave, fixed at root:
  * The giant centered watermark was `.sc-player__glyph` (item.title at --t-h1),
    and the blue tile top-left was the app-level `header.sc-nav`, not player DOM.
  * The status chip's old floating bottom position walked across the taller
    desktop stack; repositioned before any pixel complained twice.
  Verification:
  * r173-a-mock-desktop.png (movie t03, idle: pill hidden=true correct, seek 0.11%
    honest, volGone, clocks ["00:05","74:00"]).
  * r173-d-mock-desktop-series.png (series t01, awake: pill flex visible, fcard
    ep line, top bar rights=2, lime seek, nav/glyph gone).
  * r173-e/f-mock-phone*.png: phone regression clean - topbar/grade/pill/fixture
    display:none, utils contents-flattened, grad seek intact, clocks present
    (the accepted r168 delta).
  * r173-g-hub-desktop.png: hub ON still rendered the MOCK tier DOM (live
    #/player route gap, backlog). Chrome proof therefore stands on mock runs;
    graceful-fallback behavior itself is a win for the anchor law.

## - seek-from-mid and ended-resume honesty r174 -
  Standing backlog items closed this wave:
  * BOTTOM-RIGHT OVERLAP (times vs fullscreen): CLOSED by measurement, not
    opinion. Rect probes on both tiers (desktop 1280x800, phone 390x844,
    awake, t01) collected bounding rects for pill / fullscreen stop / total
    clock / seat / note / mute and tested every pair for intersection:
    zero pairs overlap on either tier. The r168 unification (clocks into the
    seek row, utils into corner groups) removed the collision at root; these
    probes are the regression guard for it. Proofs: r174-desk-rects.png,
    r174-phone-rects.png (eval payloads in the run logs).
  * SEEK-FROM-MID: verified on the mock tier end to end. Seeking to 50% mid
    playback holds: --sc-played 50%, clock 26:00/52:00, seat line admits the
    optimism ("the mock clock follows"). Proof: r174-seek-mid.png.
  * ENDED-THEN-PLAY LIE FIXED AT ROOT. The optimistic tick gates on
    transport being playing/healed, so after the script's final beat the play
    button flipped playingUI while the clock stayed frozen - and the seat
    line claimed "the mock clock runs". Root fix in the mock togglePlay: when
    play is pressed on an ended verdict, the script re-runs FROM THE POSITION
    THE HAND LEFT (elapsed kept) and the seat line says so verbatim ("Replaying
    the mock script from 26:00 - the clock follows the hand."). Ended remains
    a source verdict, never a hand verdict. Proof: r174-seek-resume.png -
    chip cycles its honest phase beats again and the clock climbs 26:00 ->
    26:01 across a 1.1s window starting from mid-position.
  Hub tier untouched by the resume fix: real media elements rewind natively on
  play() at duration, so the lie never existed there.

## - hub-tier player proven against a stub; media-error card docks in-frame r175 -
  The "player-route hub gap" diagnosis was wrong and is closed as a
  misdiagnosis. app.js parseHash (L97-127) parses player hashes correctly, and
  player.js L1259 fires the hub tier only when the id carries ':' AND
  ctx.hubSource.hubOn(); mock ids without ':' fall to the mock tier BY DESIGN.
  What looked like a dead hub route was a cold box: /healthz answered in 7.7s
  and /app/v1/home in 19.2s over 394KB against shell budgets (getHome 4000ms),
  so the mock fallback inside the probe window was honest, not a defect. Two
  lessons for future proof runs: wait ~6000ms then eval-click .sc-gate__btn on
  home boots, and player deep-links show no gate at all (by design).
  Stub method now permanent: scripts/mock-hub.mjs answers /healthz and POST
  /app/v1/play with a seat (durationMs 98*60*1000, fileName proof-copy-1080p.mp4,
  audio hindi stereo + english 5.1, url /proof-media/absent.mp4?start=N); the
  ?hub=<origin> query override redirects probe+request base. Working recipe URL:
  http://127.0.0.1:8899/packages/shell-web/index.html?hub=http://127.0.0.1:8897#/player/proof:seat
  Proof chain: .sc-player--hub true, video src from the stub origin, error code 4
  for the absent file (as designed), titlecard "proof-copy-1080p.mp4 / Playing
  the hub copy.", chips Hindi-Stereo + English-5.1, held-autoplay note shown
  because headless holds autoplay. Proofs: r175-hub-player.png (mock home rows),
  r175-stub-player.png (hub chrome idle), r175-stub-scroll.png (pre-fix overflow),
  r175-stub-dialog.png (post-fix desktop), r175-stub-dialog-phone.png (phone),
  r175-mock-regr.png (mock tier unharmed).
  Real bug found en route: the media-error card was appended BELOW the 100dvh
  stage (player.js error handler did root.append(notFound(...))), growing the
  document to scrollH 821 vs clientH 703 and creeping the site footer into the
  immersive player. Root fixes, one marker per concept: shell.css gains
  .sc-player--hub { position: relative } and .sc-empty--drop (absolute, centered,
  panel-width cap, z-index 8) so the one call site that wants an in-frame dialog
  wears the marker while mock-miss keeps its full-screen replaceChildren flow;
  notFound() accepts opts.action {label,onPress} rendered between note and the
  Back-home exit; the error handler dedupes prior drops, rebuilds the card with
  title "This copy will not play" and a Try again action (remove drops, Warming
  chip, reload, play with the held-autoplay catch). sc-button dispatches
  sc-press from its inner button.sc-btn, so host .click() does nothing - proofs
  click .sc-btn.
  Second narration bug traced with an in-page MutationObserver on
  .sc-player__statustext: the engine queues a timeupdate right after its error
  event, and lineFor()'s plain playing line clobbered the failure story ("Playing
  the hub copy." painted over a src that never decoded). Root fix: FAILED_LINE
  constant owned next to SILENT_TEXT and lineFor() grows a top-priority
  `if (r.video.error)` branch - self-clearing because video.error dies with the
  next load(), no parallel flag. Observer log before/after:
  Reloading -> Buffering(waiting) -> FAILED_LINE -> clobber, becomes
  Reloading -> Buffering(waiting) -> FAILED_LINE -> FAILED_LINE. Drops stay 1
  across retry (dedupe holds).
  scrollH 821 verdict: NOT caused by this change. The low-element walk shows
  sc-footer sitting at bottom 821 on every full-viewport route (body child is
  exactly 703), i.e. the all-routes footer peeks through an 118px wiggle on
  immersive screens. Pre-existing; filed as backlog row, left alone here.
  Phone tier proves the same chain: dialog centered at min(92vw, panel-w),
  chrome intact above and below.

## - immersive player sheds the page footer; document stops wiggling r176 -
  The r175 low-element walk blamed the all-routes sc-footer for an 821px
  document on a 703px viewport. Root cause found in app.js renderRoute: the
  footer node is permanent furniture (root.append(nav, main, footer, tabbar))
  and only two escape hatches existed - el.__scFootHidden for the sign-in wall
  and tabbar.hidden read straight from route.name for immersion. The player
  used the second hatch for the tab bar but never for the footer, so on every
  100dvh screen the footer sat in flow at 703..821: document taller than
  viewport, window scrollable by 118px into a black gap plus a footer sliver
  under an immersive stage that the master sheet (#screen-player) draws with
  no page furniture at all.
  Fix keeps one owner per concept: the immersion rule now lives beside the
  tab-bar rule that already reads route.name - footer.hidden =
  route.name === 'player' || Boolean(el && el.__scFootHidden). No new flag on
  the screen element, no CSS band-aid; the shell router owns page furniture
  visibility exactly as it already owns the tab bar's.
  Verification: hub player desktop scrollH == clientH == 703 and window
  scrollTo(0, 99999) leaves scrollTop 0 (proof r176-player-nofot.png, chrome
  pixel-identical to the r175 dialog state); phone player 747 == 747
  (r176-player-nofot-phone.png). Home regression sweep in the same round:
  sign-in wall still hides the footer (gate run footHidden true), gated shelf
  shows it again with the well owning its own 1962px internal scroll and the
  footer closing the page under the well (footHidden false, rect 703..821,
  proof r176-home-shelf-foot.png showing Top-10 row, category cards, live
  channels and games lobby above it). Home keeps its pre-existing wave-17
  window-scroll-to-footer behaviour untouched - that wiggle is intent there,
  the player wiggle was not.
## - r177 stall honesty on the player -
- Root gap: player.js listened to timeupdate/waiting/playing only. `stalled` was unwired and
  the buffered band was repainted solely from paintPos/timeupdate, so during a starve the band
  froze at its old width and the chip kept a stale word while the copy genuinely drained.
- Root fix, single owner stays player.js: named onStarve() sets the word Buffering plus
  "Buffering the copy the hub handed over.", escalates after 3000ms to Stalled plus "This copy
  is stalling - holding the frame while the hub keeps working."; attached to BOTH waiting and
  stalled. New progress listener calls the existing paintBuffered(), so the band cannot freeze
  while bytes still land. No parallel branch, no timer patchwork around the invariant.
- mock-hub gains two proof seats: slow (paced 24000-byte burst, remainder at 26s) and silent
  (headers now, first byte only after 600s). The 600s silence outlives every commit lag seen in
  headless runs, so the stalled chrome can be photographed without racing the renderer.
  silent.wav serves tone-slow.wav bytes - no extra media asset.
- Event-log proof across five desktop runs: install@t0 chip Stalled with band 0% readyState 0;
  then progress+loadedmetadata land WHILE the chip still reads Stalled and the band jumps
  0->100 (this is the new progress listener proving itself); canplay; playing flips the chip to
  Playing; currentTime climbs; ended renders the FINISHED terminal chrome.
- Visuals banked: scripts/r177-a-state-at-install.png (Playing mid-copy chrome, partial band),
  r177-b-stalled.png (Stalled plateau: chip + stall line + empty scrub + play icon),
  r177-c-recovered.png (FINISHED terminal: full green scrub, replay icon), r177-d-phone-stalled.png
  (phone 390px: chip legible, stall line wraps to two lines inside the card, clocks split wide).
- Regression: scripts/r177-f-error-card.png - the absent.mp4 error-card path is untouched by the
  new seats: docked card plus Try again still render.
- Backlog line CLOSED with facts, no code change: the suspected bottom-right clock-vs-fullscreen
  overlap does not exist. Desktop rects measured identically twice (pos [291,525,337,535],
  dur [909,525,955,535], scrub [348,523,898,538], right group [1207,554,1220,567], both
  pairwise intersections false); phone splits the clocks to opposite edges (pos [23,744,48,755],
  dur [342,744,367,755]) with scrub on its own row and the right group collapsed to zero.
- Proof-tool lessons banked: dispatch a synthetic pointermove wake plus a short wait before EVERY
  shot - player chrome auto-hides and an audio-only wav paints pure black without a video frame;
  CDP capture EXECUTES late under load (a +120s skew was observed, and in one run both shots
  landed on the post-ended surface), so shots must target stable plateaus, never real-time states;
  media events dispatch roughly ten times later than wall clock headless while resource-timing
  entries stay truthful; eval-click on a host element does not fire sc-press (the internal
  light-DOM button owns it), so playback starts via v.play() in step evals.
- Files: packages/shell-web/screens/player.js, scripts/mock-hub.mjs, scripts/webshot.mjs (one
  explicit Page.navigate so a fresh profile lands on the requested url instead of the new-tab
  page), docs/parity-dxbi.md.## - r178 hover preview - the dwell-gated enlarged tile over every rail -

Netflix case study, second beat. Wave-17's in-art overlay answers instantly;
this layer answers after a dwell with the same facts bigger. One owner:
new packages/shell-web/hover-preview.js exports initHoverPreview(); app.js
imports and calls it once beside the delegated sc-activate/sc-play listeners.

- Gate and dwell: pointerover delegation resolves closest('sc-card'); a card
  must hold the pointer 360ms before the panel opens, so sweeping a rail never
  strobes panels. Pointer class checked lazily per event via
  matchMedia('(hover: hover) and (pointer: fine)'), never cached.
- Lazy singleton: the panel node is built on first show only. Proof the touch
  tier pays nothing: phone run reports the element absent entirely
  (exists:false, coarse:true) - no DOM, no listeners firing work.
- Zero layout shift by construction: position fixed, out of flow. Proved, not
  assumed: second card rect and .sc-main scrollHeight byte-identical before
  and after the panel opened.
- Honesty: the panel repeats only what the hovered card already carries -
  posterSpec title, meta, match percent, rating chip, now badge - plus a clone
  of the live poster img so the bytes stay a cache hit. Nothing invented.
  Shape-aware width: poster 300*s, land 420*s, matching the card's own aspect.
- Activation rides the existing path: panel buttons re-dispatch sc-play or
  sc-activate ON the card node, so app.js's two delegated listeners stay the
  only routers and the focal morph still owns the transition.
- Dismissal set: pointer leaving both card and panel, any press outside the
  panel, Escape, scroll (capture, because rails scroll without bubbling),
  resize, hashchange, and the two activation events.
- Placement: prefers under the card, flips above when the viewport is short
  (proved: panel bottom 512 <= card top 522, fully on screen), clamps
  horizontally to a 12px margin (proved: right-edge pick lands at x=1039 =
  vw-12-195). Keyboard parity: focus-visible opens at once, focus loss closes.
- Paint lives in components.css after the card section: z-index 260, between
  nav (200) and modal/toast (300/350) so a preview never eats a dialog;
  surface idiom matches sc-modal/sc-toast (surface2, inset border ring, drop
  shadow scaled by --s); entry animation reuses the sc-panel-in keyframe and
  dies under prefers-reduced-motion.
- Evidence: scripts/r178-a-desktop-preview.png (hero land card, 96% match,
  cloned poster), r178-b-desktop-clamp.png (horizontal clamp), r178-d-
  desktop-flip.png (flip above over the continue row), r178-c-phone-no-
  preview.png (phone chrome untouched, panel never built).
- Observation banked, not fixed: shelf-wide rating chips read "IMDb UA" across
  every card - pre-existing hub/mock data quirk. The panel mirrors it faithfully
  rather than hiding it; data fix belongs to the hub source, backlog.
- Files: packages/shell-web/hover-preview.js (new), packages/shell-web/app.js
  (import + one init call), packages/design-kit/components.css (paint block),
  docs/parity-dxbi.md.## r179 - boot splash never-blank first frame; rating chip gets ONE owner (cert vs score)

Two root fixes landed together under one theme: the first frame must look deliberate,
and every chip must claim only what it knows.

### Fix 1 - static boot splash (blank-first-paint closed)
- Cause traced in app.js bootstrap: `#sc-root` stayed empty until the whole module
  graph plus `theme.apply(DEFAULT_PACK)` finished, so a cold real-network visitor saw
  a bare page before the gate. The delay was never getProfiles (that is a synchronous
  map in mock-source.js L681) - it was everything-before-first-render.
- Fix: `packages/shell-web/index.html` now carries a parse-time plate (`#sc-boot`,
  SCENIX wordmark + "Preparing your shelf"), styled once in shell.css (`.sc-boot`,
  fixed inset 0, z 500, `var(--bg)`). app.js retires it right after `await renderRoute()`
  with one WAAPI 240 ms fade; `motion.reducedMotion()` (the existing owner of that
  flag) skips straight to removal. No timers, no second opinion about reduced motion.
- Honesty about evidence: warm local boots finish before the first webshot step can
  observe the plate (run A/D evals show splash coexisting with a painted root, and
  `{splashGone:true}` post-boot in runs B and D - no lingering overlay over toasts or
  morph layer). The guaranteed window is the cold one: parse-time markup cannot be
  missed regardless of how long modules take.

### Fix 2 - rating chip semantics owned once (rating-chip.js)
- Discovery: fixture ratings are not scores at all. `mock-source.js` item() call sites
  pass `'UA'`, `'U'`, `'A'` - Indian certification classes. Both consumers (sc-card
  badge, r178 hover-preview fact row) stamped a yellow IMDb tick on every string, so
  cert titles read as if IMDb had voted on them ("IMDb UA" chips in r178 proofs).
- New owner: `packages/design-kit/components/rating-chip.js` exports `ratingKind()`
  (score regex / cert set incl. U, UA, A, S, UACP7+, U/A13+ variants / anything else
  earns no claim) and `buildRatingChip()` returning nodes. sc-card `_render` and
  hover-preview fill() both defer; cert face paints a bordered `.sc-rating-tag`
  (components.css, geometry shared, ink follows each host surface), score face keeps
  the yellow tick. Unknown strings render plain - no invented authority.
- Fixtures untouched: the data was intentional; the display was lying.

### Verification (webshot, proof URL unchanged)
- Run B desktop: all six visible badges `{txt:'UA'|'A', cls:'sc-card__badge sc-rating-cert'}`;
  dwell-opened panel reports `{open:true, ratingCls:'sc-hpreview__rating sc-rating-cert',
  ratingTxt:'UA', hasTag:true, imdbTick:false}`; `{splashGone:true}`. Pixels: r179-b.
- Run C phone 390x844 touch: same cert classes on badges; hero + captions spaced
  correctly. Pixels: r179-c.
- Run D: `{splash:true}` with root painted at step start, `{splashGone:true, gateSeen:true}`
  after boot. Run E settled a false alarm: `posterSpec.title` carries its spaces verbatim
  ("The Great Grand Superhero"); the tight-looking panel glyphs are scale kerning, not
  a data defect (title path untouched since r178).
- Tool lesson banked: the preview dwell trigger is **pointerover**, not pointermove -
  synthetic probes must dispatch `new PointerEvent('pointerover',{bubbles:true})` on the
  card node or the panel never opens (cost one wasted run this round).

- Files: packages/design-kit/components/rating-chip.js (new),
  packages/design-kit/components/sc-card.js, packages/shell-web/hover-preview.js,
  packages/design-kit/components.css, packages/shell-web/index.html,
  packages/shell-web/shell.css, packages/shell-web/app.js, docs/parity-dxbi.md.## r180 - player video surface owns no colour (bed art through to first frame)

Root fix, single owner. `.sc-player__video` carried `background:#000` at the base
rule while the phone tier re-granted `transparent` inside its own media block.
Consequence on desktop: an opaque black box sat over the bed art before the
first frame decoded (the glyph and warming chip survived only because they
stack above it), and once the picture landed the letterbox bars stayed black
even though the sheet intent (frame B: blurred bed edge to edge, crisp picture
centred) wanted the bed to read through. The fix moves transparency into the
base rule - the one owner of playback-surface paint - and deletes the phone
override, now redundant. Both tiers agree by construction; the gradient
stage-light is what shows when a copy carries no art at all.

Routing truth found en route (cost one wasted capture pair): fixture ids
without a colon (`t01`) never reach `buildHubPlayer` - renderPlayer sends them
to the wave-8 mock stage, which has no `<video>` element at all. Only a colon
identity with a hub answering gets the real surface. The working proof entry
stays the r175 deep link `#/player/proof:seat`, which shows no gate by design.

Proof (webshot, headless 1280x800 and 390x844 touch):
eval JSON `{hub:true,video:true}` then `{bg:"rgba(0, 0, 0, 0)",err:true}` on
the desktop run - the stub seat's absent.mp4 error dock centres over the
gradient stage-light instead of a flat black void: r180-a-hub-idle.png.
Phone tier pixel-unchanged after the override removal: r180-b-hub-phone.png.
Honest limit recorded: bed art rides `--sc-bed` only when hub meta answers with
a backdrop or poster (the builder sets it from `j.backdrop || j.poster`); the
stub hub serves no meta, so these captures show the gradient, not art. The
art-under-video mechanism itself is structural: the bed img and scrims stack
below the z-auto video element, so transparency is what lets them stand
through until the first frame paints.## r181 - mock-hub learns byte ranges; headless media-stream quirk measured

Root-level scaffold fix. The proof media route always answered 200 with the
full body and never advertised ranges, so a mid-playback seek re-buffered from
zero and seek-from-mid on a healthy source could not be honest even in
principle. scripts/mock-hub.mjs now parses a single byte range (suffix form
included), answers 206 with content-range, advertises accept-ranges on every
wav response, paces the throttled and silent scripts relative to the requested
window instead of fixed file offsets, flushes headers immediately instead of
holding them until the first body write, and logs one [media] line per request
(status, byte window, raw range header) so future proof runs can read server
truth from job stdout. Verified with curl: no range gives 200 + accept-ranges;
bytes=320000- gives 206 content-range bytes 320000-480043/480044 with
content-length 160044.

Harness quirk pinned while chasing a stuck readyState (measured, not guessed):
on this headless build the media element receives nothing from an HTTP-served
wav, while fetch() on the identical url collects the 24000-byte burst and a
data-uri wav decodes to readyState 4. Seven bare Audio elements in one page
each produced a server-side request and burst yet fired only loadstart - no
loadedmetadata, progress, canplay or stalled - and flushing headers changed
nothing. Decoder and transport both work; the element's own resource path to a
streamed http body is what dies here. Consequences recorded honestly: the
chrome-state proofs (warming / buffering / stalled / ended / error docks) stand
as before because they never needed decoded bytes; picture-frame and
end-to-end seek-from-mid pixel proofs stay deferred until a hub or build whose
element consumes streams arrives. No shell code changed this round - the quirk
is environmental and the range fix is scaffolding truth.### r182 - player bar audit: centre-occupant invariant + real corner tap boxes (closes the p81 overlap item)

Measured on live proof seats (webshot pixels + geometry eval, both tiers):

- The standing "times vs fullscreen overlap" item is CLOSED by measurement: pairwise rect intersection over clocks / seekrow / utils groups on desktop (vw 1246) and phone (vw 390) returns only the by-design nesting of the clocks inside the seekrow; the times row and the fullscreen glyph sit on distinct rows at every tier. Evidence: pre-fix shots scripts/r182-a-desk-bar.png and scripts/r182-b-phone-bar.png plus the eval JSON overlap arrays.
- Real defect found instead: the centred error dialog (.sc-empty--drop, z-index 8) and the transport cluster fought for the same pixels. elementFromPoint at frame centre returned sc-empty__note while .sc-player__btns measured (0,393,390x58) underneath it - on phone the play disc simply vanished under the dialog while an errored copy was on screen.
- Second defect: corner utility buttons had no box at all. The desktop min-width:761 block set width:auto / padding:0, so mute, subtitles and fullscreen were bare 13px glyphs; the phone immersive block gave them 32*s, measured 23px. Both sat under the 24px tap floor.

Fixes (packages/shell-web/shell.css, one owner per concept):

1. Centre-occupant invariant, base player section: `.sc-player:has(.sc-empty--drop) .sc-player__btns { display: none; }`. While the dialog owns the middle, the cluster yields it on every tier; the edges keep clock, scrub and utilities. A recovered copy (Try again succeeds, dock removed) brings the cluster straight back. transportrow is display:contents on both tiers, so yielding leaves no empty band.
2. Desktop corner buttons regain a real 40*s inline-flex box; the svg keeps its own size inside and hover stays a colour shift, not a chip (min-width:761 block).
3. Phone corner buttons 32*s -> 44*s (phone immersive block), clearing the 24px floor with margin.

Verification, four states (eval JSON + pixels):

- phone + dock: btns display none, utils 32x32, centre hit = dialog note - scripts/r182-d-phone-dock.png
- phone without dock: btns flex centred (0,393,390x58), utils 32x32 - scripts/r182-e-phone-silent.png
- desktop + dock: dialog clean, no disc tucked under the card edge - scripts/r182-c-desk-after.png
- desktop without dock: btns flex (26,437,1194x52) - scripts/r182-g-desk-silent.png### r183 - shelf voice pass: one casing rule for rail headings, one owner for resume-bar thickness

Measured first, on live mock hub home (webshot eval JSON, desktop 1280 and phone 390):

- Rail headings: 'Continue watching', 'Trending now', 'Top 10 today' all sentence case at 16.8px/700/-0.084px/#e5f2ff, while the synthesised reco shelf printed 'Recommended for You' - a hardcoded Title Case string among sentence-case siblings. The sheet's phrase is copy, not a casing law; one capitalised heading reads as an accident.
- Resume bars: components.css owns .sc-card__progress at 5px*var(--s); shell.css overrode the continue row to 4px*var(--s) inside a block whose contract is caption DNA only. Measured drift: continue 2.59px vs every other rail 3.24px on desktop, with no stated invariant behind the thinner bar.
- The standing 'continue-card opacity diff' item closes by measurement here: a descendant-by-descendant computed-opacity dump of the continue card vs a trending card shows identical values everywhere (rating tag .92 both, hover overlay 0 both, everything else 1); the only deltas are the declared DNA (title weight 500, meta rgba(255,255,255,.4)) plus the undeclared progress height retired below.

Fixes:

1. screens/home.js: reco heading becomes 'Recommended for you', with a comment naming the shelf-heading voice rule so the next synthesised shelf defers instead of reinventing casing.
2. shell.css: the #sc-rail-continue progress-height override is deleted; the base owner governs every rail. r183 comment records the retirement and the measured numbers.

Verification after:

- phone: four headings read 'Continue watching' / 'Trending now' / 'Top 10 today' / 'Recommended for you', all displayed; progress heights collapse to one value per rail (3.6px class, subpixel jitter aside). Plate scripts/r183-a-home-phone-post.png.
- desktop: continue bars now 3.23-3.24px like every other rail (was pinned 2.59px).### r184 - row-heading optical spacing: word breaks restored at the type owner

Pixel sweep of the Top-10 shelf surfaced an optical defect that measurements alone missed and then explained: at row-title size and weight the house face keeps very tight space advances, so 'Top 10 today' rendered as one fused cluster ('Top10today') while sibling strings like the rail note kept visible gaps. In-page range widths proved the spaces were present with advance (~2.9px each at 16.8px) but optically invisible; an injected-word-spacing A/B (scripts/r184-b-desk-top10-zoom.png vs scripts/r184-c-desk-top10-ws2.png) showed +0.12em restores the word breaks cleanly.

Fix: .sc-rail__title gains word-spacing: 0.12em in components.css - the selector already owns row-title tracking (the dxbi citation sits beside it), so the tuning lives with the other typographic decisions instead of a shell override. Em units make the rule tier-proof: desktop measured 2.0px added at 16.8px, phone computed 2.4px at 20px from the same single declaration.

Suspicions closed by measurement this round (no code change):

- Rank numerals: transparent fill is deliberate - white stroke plus dark halo (components.css r166 comment); legible over light and dark art in both tiers.
- Card caption clipping: phone top10 titles measure clientHeight == scrollHeight == 17px at caption width 185px for all ten cards - the line-clamp never engages and nothing escapes; the apparent sliced 'The Last Projectionis' was an image-edge artifact of the downscaled plate.
- Heading casing and resume-bar uniformity from r183 re-confirmed on the phone tier during this sweep.

Verification plates after: scripts/r184-d-desk-top10-post.png (byte-identical sha to the winning A/B plate, proving the natural state now matches the tuned style) and scripts/r184-e-phone-top10-post.png ('Top 10 today' and 'Recommended for you' both read as spaced words).### r185 - one negotiation per seat ask: play dispatch coalescing proven on a lagging hub

The parked backlog item "hub-port dispatch coalescing" finally became measurable this round. scripts/mock-hub.mjs gained a --lag flag that delays ONLY the seat answer (media and healthz stay instant): it opens an observation window where re-open races can be photographed, and doubles as the slow-negotiation case the first-frame honesty target asks for. A second instance on port 8898 with --lag 2500 serves these proofs without touching the default 8897 instance.

Baseline against the lagging hub: deep-link into #/player/proof:seat, bounce home-and-back inside the 2.5s window, and count completed POST /app/v1/play entries in resource timing. Two answers arrived, starts 5929ms and 6448ms apart - the second open negotiated the same identity while the first was still thinking, exactly the waste the backlog described.

Fix at the owner: playIdentity in packages/shell-web/hub-source.js now keeps a module-scope playInFlight map keyed by JSON of everything the body carries (identity, positionMs, audio, sub, audioMix). An identical ask arriving while one is in flight returns the same promise; a genuinely different ask - retry from zero, new track picks - gets its own door. The settle path clears the slot only if the entry is still its own generation, so a successor registered during settling is never evicted. Waiters share one result object; nothing mutates the seat after delivery.

Verification chain, all against the same lagging instance:

- Post-fix replay of the race: ONE post, single start 6432ms - the overlapping open rode the in-flight promise.
- Regression guard: re-open AFTER the first seat settled still dispatches fresh - two posts, starts 6353ms and 10202ms - so the dedupe never swallows a legitimate later request.
- Surface proof after a doubled open: scripts/r185-c-desk-after-coalesce.png shows one clean honest-error card ("This copy will not play") fed by the shared seat, no duplicated chrome.
- Honesty plate mid-negotiation: scripts/r185-a-desk-negotiate.png - NEGOTIATING chip with the cold-source sentence, "Seat: waiting on the hub answer", "The hub copy is still on its way": the lag is announced instead of faked.

Transcription lesson logged again: the codec literal is av01.0.05M.08; two patch attempts failed on my hand-typed av01.005M.08 before a byte-level dump named the truth. Grep or read verbatim before every old_string.### r186 - real video bytes enter the proof kit: marker.webm plus a container-blind media owner

Until now every player proof on this repo rode audio-only wav seats or the absent-copy error path: first-frame paint and mid-file seeks could be argued about but never photographed, because no real video bytes existed locally and ffmpeg is not installed. This round manufactures them in-repo. The generator recipe stays beside its fixture at scripts/proof-media/gen-marker.steps: a canvas paints a second-indexed colour band, a white flash bar on band three, a running timestamp and a moving locator rectangle; MediaRecorder captures that stream for four seconds inside headless Chromium; the webm leaves the page through sliced base64 evals and lands as scripts/proof-media/marker.webm, 55944 bytes, byte-exact against the size the page claimed.

Two tool truths fell out of the exfil. Webshot truncates any single eval result near four thousand characters, so one-shot base64 silently lost its tail; slicing into bounded chunks and reassembling outside the page is the durable shape. And PowerShell's greater-than redirection writes UTF-16LE, which made the first decoder blind until it tried both readings.

With bytes in hand the mock hub grew up: the proof-media route now maps any known extension to its content-type (wav, webm, mp4), keeps missing files an honest 404, and its Range machinery is container-blind by construction - one owning window serves all copies. A marker identity answers a four-second seat pointing at the recording.

Proofs captured against the live page:

- Fast first frame, measured in the open: navigation, hash change, wake, and by the first plate the copy is already two seconds into playback with readyState four - seat, load and decode together inside roughly a second after the route flip. scripts/r186-a-desk-firstframe.png shows the whole deliberate surface while moving: PLAYING chip, honest seat line, track chips, muted-auto-play notice, live progress over 00:04.
- Full playthrough honesty: the clip reaches its declared end, ended true, and resource timing shows exactly ONE media request for the whole run - no stray refetches.
- Seek-from-mid on a healthy source, photographed: pausing onto 3.0s lands on the green flash band reading 3.10s (scripts/r186-c-desk-seek-mid.png). Notably the network log gains no second entry: fifty-five kilobytes fit entirely in buffer, so the browser answers the seek from memory. That absence is the finding, not a miss - a healthy small source must not touch the wire for a seek, and the r181 Range fix stays proven separately by the throttled tone stream.
- Seat duration claims four seconds against a 3.82-second recording; the 180ms delta is below anything the chrome displays and was left alone rather than papered over with a fabricated precision.
### r187 - first-frame crossfade: the picture emerges from the bed, never pops over it
- Owner split: shell.css owns the look (.sc-player__video sits at opacity 0 until
  player.js flips .sc-player__video--seen; the seen rule transitions opacity over
  --motion-med on --ease-arrive; a local prefers-reduced-motion block kills the
  travel). player.js owns the moment: one loadeddata listener adds the class once -
  loadeddata is when a frame has actually decoded, while 'playing' can be held back
  for seconds by autoplay policy. Adding twice is a no-op; teardown discards the
  element with the screen.
- Pre-reveal stage proven unchanged: gradient bed under NEGOTIATING chrome with the
  honest wait lines (plate r187-d). A silent engine never decodes a frame, so an
  unseen video stays invisible over its bed - the wave 15 honesty survives.
- PROOF GAP FOUND AND CLOSED IN THE TOOL: headless Chromium reports
  prefers-reduced-motion: reduce unless something overrides it, so every CSS
  transition in earlier webshot proofs silently landed on its end state and motion
  itself stayed unproven. scripts/webshot.mjs gains --full-motion (CDP
  Emulation.setEmulatedMedia no-preference), documented beside --reduced. This
  round's fade was the first proof that needed mid-flight pixels and it exposed
  the default; both doors now exist for every future motion claim.
- Timeline sampler on a 50ms grid against the 2500ms-lag hub: computed opacity ran
  0 ... 0 -> 0.86 -> 0.99 -> 1 across about 200ms, matching --motion-med 240ms on
  cubic-bezier(.16, 1, .3, 1). The reduced-motion emulated run sampled 112 points
  with ZERO intermediate opacities: the fact without the travel.
- Phone tier untouched structurally: the seen class lands, metadata sets the
  320/180 picture-band aspect, plate r187-f shows the full chrome column - header,
  utility row, FINISHED chip, times, seat line - over the flash band.
- Plates banked: r187-a desk reveal with chrome, r187-b late frame after idle hid
  the chrome, r187-c settled, r187-d pre-frame bed window, r187-e late frame,
  r187-f phone settled. Mid-fade PIXELS were not captured: a 240ms window loses to
  shot-commit jitter, so the sampled opacity curve stands as the mid-fade evidence.
### r188 - skeleton shimmer closed with evidence, dead tokens gone, search field rhythm owned
- Skeleton-shimmer reduced-motion item CLOSED PROVEN (it was never stale, only
  unprovable until r187 gave the doors). Search screen under throttle 96kbps/400ms:
  computed style sampled every 40ms during the skeleton window. Full-motion door:
  animationName sc-shimmer at 1.6s, and plate r188-a-desk-shimmer shows the
  travelling highlight band over six card skeletons. Reduced-motion door: animationName none at 0s and
  plate r188-r shows the same shapes as flat raised surfaces. The motion.css gate
  (global 1ms clamp plus the explicit .sc-skeleton__fill rule) fires exactly as
  written. Backlog item retired.
- Dead tokens removed: --numeral-w / --numeral-h sat in tokens.css with zero
  consumers anywhere in css or js (theme-sdk maps only the numeral stroke/fill
  vars, components.css draws the rank numeral from --numeral-stroke alone). The
  wave-era rank-geometry pair went unused when r184 moved numerals to transparent
  fill; deleting leaves one source of truth for numerals.
- Search field adopts the .sc-field form rhythm (flex column, token gap): a bare
  wrapper had left the label flush on the glowing input border. Measured before
  and after; gap resolves through --s like every other token.
- COLLISION INVESTIGATION, DISPROVED AND RECORDED: plates still read as if a
  line struck through the search label. Probes: label rect 75..87 vs input top
  96 (clear), single label node, no text-decoration, elementsFromPoint stack at
  label centre shows LABEL -> field -> screen -> main with nothing painted over,
  focus-ring toggle changes nothing at the label. Verdict: subpixel antialiasing
  seam on ~9.7px meta type against the dark bed, not a layout defect. Ring and
  toggle plates banked (r188-d/e) so the next reader does not re-run this hunt.
  Candidate follow-up if it ever bothers anyone: raise the --t-meta floor.
- Plates banked: r188-a-desk-shimmer (shimmer running), r188-r-desk-shimmer-rm
  (static), r188-c-desk-search-fixed, r188-d-ring-on, r188-e-ring-off.
## r189 - pressed sc-chip was white-on-white; gate/add screens filmed on both tiers

- **Defect found by first-ever phone/desk plates of the gate and add screens**
  (plates r189-a/b/c): the pressed `sc-chip` rendered as a BLANK pill. Root cause
  at token level: components.css pressed rule paired `background: var(--ink)`
  with `color: var(--on-brand)`, and its comment claimed the tokens "resolve to
  exactly that pair (white-on-black)" - false in this theme, where `--ink` and
  `--on-brand` are BOTH `#ffffff` (tokens.css L58, L107). Contrast 1.0:1, label
  invisible. One owning rule, two surfaces hit: profile-add Languages chips and
  every search filter chip.
- **Fix (root, one rule)**: pressed state now wears the filled-control voice the
  ecosystem sheet already mandates - flat controls take the brand end so pressed
  states read like the sheet toggles (tokens.css r162 note; `sc-btn--primary`
  L530 uses the identical pair). New pair: `background/border-color: var(--brand)`
  + `color: var(--on-brand)`. Comment corrected to tell the truth about the old
  pair instead of repeating the lie.
- **Theme-pack truth banked**: the live pack is `scenix-console` (app.js registry;
  brand `#2D8CFF`, chipBg `rgba(201,228,255,.13)` - the sampled unpressed chip
  colour matched it exactly). Packs map ~40 colour keys but NOT on-brand, so
  `--on-brand` stays `#ffffff` under every pack; the pressed pill therefore takes
  each pack's brand fill with white ink. Console contrast 3.33:1, default-violet
  surface 4.52:1 - same accepted tradeoff as primary buttons, noted not chased.
- **Proof**: add-screen desk + phone eval sampled the pressed chip computed style
  -> `rgb(45,140,255)|rgb(255,255,255)` (plates r189-d/e); search route re-proved
  end-to-end: type 'star', click the INNER `.sc-chip` button, sample all six ->
  first chip `true:rgb(45,140,255)|white`, rest unpressed translucent (plate
  r189-f shows the blue 'drama' pill with a readable label). Probe lesson banked:
  sc-chip listens on its inner button, so `host.click()` is a silent no-op -
  click `main sc-chip .sc-chip` in proofs.
- **Disproven, banked so nobody hunts again**: (a) the preview-tile kind badge is
  NOT clipped - rects measured tile 42-184 vs badge 145-178, fully inside at 6px
  inset; the "cut pill" look is downscale muddling, third instance of this class
  after the r188 label seam. (b) The missing SCENIX wordmark next to the nav mark
  is deliberate: shell.css L59-60 "The gate lockup keeps the letterspaced word;
  the bar no longer carries one", hidden under 1100px by design.
- **Observation, no change**: phone gate wraps its tile row 3+1 (Aarav/Isha/Ruhi
  then Add Profile), centred, with Manage below. Reads as a secondary-action
  cluster rather than an accident; four-across would need tiles under ~86px and
  the sheet's proportions. Left alone until a stronger signal arrives.
- Plates banked: r189-a-phone-gate, r189-b-phone-add, r189-c-desk-add,
  r189-d-desk-add-fixed, r189-e-phone-add-fixed, r189-f-search-chips-fixed.
## Round 190 (2026-12-22): phone-tier first-class sweep - twelve routes at 390x844

- **Sweep**: every route never before shot at phone tier captured at 390x844
  `--touch` through the shared step template (gate click + hash nav), plates
  r190-a..l covering search, detail, browse, categories, channels, mylist,
  games, gallery, party, settings, sources, manage. Hash verified per run so
  each plate sits on its intended route.
- **Verdict: 12/12 pass, zero real defects.** Bottom tab bar present with the
  correct active entry on every screen; chip rows wrap cleanly; cards drop to
  two columns where desktop shows rails or grids; empty states stay honest
  (mylist empty card, search field-plus-note block). Browse art even proved the
  fixture pairing live: titles sit over their own artwork.
- **Four suspects judged by DOM measurement, all disproven** - the downscale
  squint illusion class again (after the r188 label seam and the preview-badge
  clip): (a) settings tab strip looked like it clipped "Account", but the nav
  measures scrollWidth 503 vs clientWidth 330 - the designed r167 horizontal
  scroll strip - and the Account rect right edge 366 plus the cache-scale
  "Infinite" label at 360 both sit inside the 366px content edge. (b) the
  detail kicker read as "SY NO PSIS", yet both `.sc-detail__sechead` heads
  compute identical tracking (1.41px at 10.08px) with scrollWidth equal to
  clientWidth 364 - uniform letterspacing, nothing broken. (c) cast names
  looked descender-clipped, but every `.sc-detail__pname` measures
  clientWidth equal to scrollWidth with overflow visible - no truncation
  anywhere. (d) the manage button read as "Addprofile", yet it computes
  word-spacing 0 with normal letter-spacing at 14.4px, byte-identical styling
  to the neighbouring "Change PIN" that reads fine.
- **N1 closed** in V2-KNOWN-ISSUES.md: the structural fix already shipped
  (mock-source.js `item()` carries art with title in one call); this round
  supplies the live proof - browse pairs "Aadi Anant" with its Devanagari-logo
  art and "The Great Grand Superhero" with its own poster, detail shows
  "Dil Se" over the Z DIL SE logo band.
- **Observation, no change**: the search phone empty state leaves a large dark
  field under the input. Honest by design - no query typed, and the note line
  says results come live from the hub - so suggestion chips there would be
  content, not layout. Left alone until a stronger signal arrives.
- Plates banked untracked: r190-a-phone-search through r190-l-phone-manage.
## r191 - scrub-bar frame previews (seek thumbnails)

Netflix case study, player beat: rest or drag the scrub bar and a floating
16:9 panel shows the frame at that instant with its mm:ss label, instead of
the viewer guessing from time alone. New owner module
`packages/shell-web/seek-thumbs.js`; `screens/player.js` only stages doors
(wrap, range input, seated video, offset + span getters); the paint block in
`shell.css` reuses the hover preview's surface language (surface2, inset
border ring, card radius).

Parity beats covered: mouse hover, touch drag (pointermove during the
gesture) and keyboard arrows (range input events) ride one show path; the
panel lives inside `.sc-player__scrub`, so folding idle chrome folds it too;
pointer-events none keeps the bar grabbable underneath.

Honesty gates, all deliberate absences rather than fake art: dead duration
never builds the layer; an unseekable copy skips silently; a tainted canvas
retires the layer for the session; a hub re-open that swaps src resets the
sampler and every verdict with it.

Two real bugs found and fixed while proving: (1) `scrubWrap` was missing
from the wireHubPlayback door bag - ReferenceError, added; (2) the canvas
taint gotcha - a media element WITHOUT the crossorigin attribute taints the
canvas even when the hub sends access-control-allow-origin, because the
fetch itself must run in CORS mode; the sampler now asks for CORS first and
falls back to one bare load if the host refuses CORS-mode fetches.

Self-verifying proof: marker.webm burns its own running clock into every
frame, and the thumb frames read 2.51s / 2.01s against seeks of 2.4s / 2.0s
on desktop and phone - the pixels agree with the seek math.

Scope note: attached to the main player route only; the fixture-plane
player variant keeps its plain bar this wave.

Plates: `scripts/r191-a-desk-thumb.png` (hover, desktop),
`scripts/r191-b-phone-thumb.png` (drag, phone),
`scripts/r191-c-desk-diag.png` (probe run).

Observation accepted as-is: on phone the dragging panel briefly covers part
of the status pill row; it is transient and floats like Netflix does.
## r192 - reference UI alignment (owner ruling: the downloaded HTML sheet IS the target)

Source of truth for the look: `C:\Users\dev\Downloads\design-32a286f7-f172-454f-9907-215ce0d172ff.html`
("Stremio Design Ecosystem" sheet, 674 lines, Tailwind CDN mock). Owner ruling 22 Dec 2026:
where this session's older product notes disagree with that sheet, the sheet wins.

Reference palette (verbatim from its :root):
- bg `#0D0B20`, surface `#181726`, deep indigo page `#060846`
- brand gradient `linear-gradient(9deg, #1155D9, #7B5BF5)` (blue -> violet, 9deg)
- semantic lime `#6DBB00` (badges, scores, live dots, active-nav indicator)
- glass `rgba(255,255,255,0.04)` + blur(12px) + border `rgba(255,255,255,0.08)`
- ink white; muted copies at white/40-white/60; focus ring `#7B5BF5` 4px offset 4
- type: Plus Jakarta Sans 400-700, body letter-spacing 0.4px
- radii: cards 12px, fields 14px, chips/buttons fully round
Screen inventory (verified against the sheet body, 674 lines): 01 profile gate
(swatch tiles rounded-2rem border-4 white + violet glow), 02 TV home dashboard
(top gradient-fade nav bar, active link white + 4px violet underline, billboard
left-aligned with lime badge-cinema pill and gradient Watch Now pill, Continue
Watching row of w-80 aspect-video poster-cards with violet progress fill and
title+meta BELOW the art), 03 desktop detail (icon sidebar, 450px hero, gradient
Play Movie + glass Add to Library pills, three-column synopsis/cast/reviews),
04 settings (surface sidebar + pane column, white/10 toggles with white/20 knobs),
05 mobile feed, 06 mobile player (back circle, centred title + white/40 meta,
bottom strip = time / gradient scrub / lime live pill / cast - nothing else).
The sheet ships NO search screen and NO desktop player screen; those two v2
surfaces are designed FROM the sheet's language, not copied from it:
- Search (derived): one glass field, rounded-14, violet search glyph left,
  transparent input, placeholder white/40; chip row under it (active = brand
  gradient + white text, idle = white/10 border + white/60 text); results on a
  centred max-w-6xl column of poster-cards - aspect-video art, title below the
  art, meta white/40, hover scale-105 - mirroring the sheet's card anatomy.
- Player (derived, owner ask "Netflix clean"): while playing, only the video and
  the idle-hidden chrome row survive: skip-back glass circle, PLAY as a w-16
  gradient circle, skip-forward glass circle, mm:ss time, flex-1 scrub (violet
  fill), volume, gear, fullscreen. Chip selects, the seat/subtitle fact lines and
  the hint line move into a gear-opened details tray; the persistent title block
  goes with them. No permanent extra rows over the picture.
- Home: sticky glass nav bar, wordmark in gradient text, billboard with skewed clip-path,
  Watch Now = gradient rounded-full, More Info = glass rounded-full; rails scroll-snap.
- Detail: skewed hero, kind pill in lime text, gradient Watch Now + glass Add to List,
  cast avatars as gradient circles with initials, review cards with amber stars.

ROOT CAUSE of "old theme ka blue everywhere" (found r192, fixed this round):
tokens.css already carried the reference palette, but app.js ran `DEFAULT_PACK =
'scenix-console'` and applyPackTokens repaints every mapped colour variable at runtime.
The Console pack is the legacy blue world (bg #020814, surfaces #071225/#0D1D38, brand
#2D8CFF, focus ring #EAF7FF) - so every screen shipped blue despite the sheet palette
sitting in tokens.css. Fix: scenix-scene's colour tokens rebased onto the reference
palette (lime/match/live kept as fact hues), `DEFAULT_PACK` switched to 'scenix-scene',
and the stray hard-coded blues in shell.css/tokens.css repointed at tokens. Packs stay
five; the other four remain opt-in variants, none of them the default any more.
## r192 - search portrait grid, player focal chrome, focus-ring ruling

Wave scope: sheet S06 search rebuild (portrait poster-first cards, field pill,
chip filters), player chrome focal pass (white centre disc, glass skip pair,
facts row), plus two systemic rulings taken from plate review.

### Search (sheet S06, ref-d master sheet)
- Field pill: radius 16s, padding 0 20s, gap 14s, idle border white/.1 over
  rgba(.05) fill; :focus-within draws brand border plus a 40s violet bloom.
  The magnifier glyph ships as a span inside the field (icons.js import), 24s.
- Results grid: auto-fill minmax(clamp(10rem,16vw,13.5rem),1fr), gap 20s;
  card hover SCALE removed here because portrait posters already lift by art.
- Card art prefers POSTER shape first (data-shape poster), title and a
  year-duration meta line sit BELOW the art. This SUPERSEDES the wave-17
  landscape-row note for the search screen; home rails keep their own shapes.
- Chip filters: genre then year pills; pressed state is now GLOBAL
  (--grad-brand fill, transparent border) in components.css for sc-chip.
- Honest diagnostics survive: hub refusal falls back to the local mock copy
  and says so in the note line; empty query result panel states the miss.

### Player chrome (ref-a desktop player + ref-d S05)
- Centre play disc is WHITE on every tier: three sheets agree (S05 w-20 white
  with dark glyph; ref-a mobile play w-20 h-20 WHITE text-black). The desktop
  tier block still carried --grad-brand from an older wave and beat the base
  rule on source order - fixed at that block; the old "gradient stands in for
  the sheet 135deg" micro-deviation note is retired with it. Violet halo
  (0 0 80s rgba(123,91,245,.45)) replaces the sheet's long black drop shadow.
- Skip pair (back/fwd) wears quiet glass circles rgba(255,255,255,.1) blur(8)
  on ALL tiers now; desktop and phone tier blocks previously forced them to
  transparent bare glyphs, overriding the base glass rule. Hover lifts to .2.
- Titlecard lockup moves TOP-LEFT on desktop: glass back circle, uppercase
  eyebrow (the SAME 'Now playing' string both tiers, styled per tier), title,
  one-line note. Phone keeps the centred top lockup untouched.
- factsRow wrapper added under the audio row for fact/seat/note spans; on the
  desktop tier the display:contents ordering renders that line above the
  transport row (observed in plate, reads clean, accepted this round). Phone
  shows the seat line under the seek row. Revisit if a later wave reorders.
- Multi-audio chips render bottom-left beside the seat span; plate review once
  misread stacked chips as a paint duplication - they are distinct surfaces.

### Focus ring ruling (systemic, design-kit/focus.js)
- FOCUSABLE drops input and textarea; select stays. Text-entry surfaces own
  their focus language: the search field speaks through its :focus-within
  border plus bloom (sheet S06). The D-pad ring pad (rect width * 0.012) drew
  a ~12px halo around the full-width input and read as a stray second box in
  plates. Discrete controls keep the ring unchanged.

### Plate-fidelity note (headless shots)
- webshot --w 1280 --h 720 yields a ~1246x623 inner viewport, so app.js
  computeScale() pins --s near 0.577 and every calc(px * var(--s)) metric in
  plates renders ~42% small. That is the designed scale path, not a defect;
  shoot larger viewports when absolute-size fidelity must be judged.

### Open gaps carried forward
- toItem carries no rating, so rating-chips cannot paint on cards yet.
- Desktop facts/status line placement above transport is cosmetic-tolerable.
- Section 33 type candidates banked: Plus Jakarta Sans, letter-spacing .4px,
  weights 500/600/700, tracking-widest kickers - adoption still undecided.

Plates kept as untracked evidence: scripts/r192-home-{desk,phone}.png,
scripts/r192-search-{desk,phone}.png, scripts/r192-player-{desk,phone}.png.
## r193 - search sheet S06 close-out: recent tokens + top result
- Recent searches: localStorage key `scenix.recentSearches`, cap 6, case-insensitive
  dedupe keeping newest; committed on every settled query (hit or honest miss);
  row hidden while empty. Token = pill white/5 fill, white/10 border, white/60 ink
  with a stroked clock glyph (new icons.js path, family-consistent). Click re-runs
  through the existing input event - one pipeline owner, no second search path.
- Always-visible row rationale: webshot runs a fresh profile (empty storage each
  run), so the row is seeded inside the same steps; desk+phone plates prove chips
  and results coexist in one frame.
- Top result: first hit takes `sc-search__top` + `now="#1"`. Violet ring rides
  `.sc-card__art` because the radius and overflow live there; the lime badge face
  overrides `.sc-card__now` from shell.css (search scope owns the exception).
- Root fix found en route: components.css keyed the live-red badge on
  `[data-now='live']` but the setter writes the plain `now` attribute - selector
  fixed to `[now='live']`; the red face had never painted for any consumer.
- Settings parity re-check: settings screen already carries the sheet DNA (r168
  era compose-only build) - no rebuild owed. Volume slider re-add stays deferred:
  r172 retirement (mute door owns volume) stands until sheet evidence appears.
- Plates reviewed PASS: r193-search-desk.png (RECENT row + clock chip, lime #1,
  violet ring, filters below), r193-search-phone.png (same trio at 390px, two-col
  grid, tabbar Search active).

## r194 - grid screens escape the directory measure (browse + my list)
- Defect proven on plates: .sc-mylist and .sc-browse inherited the wave-9 shared
  max-width calc(1040px * var(--s)), so desktop grids stranded over half the
  viewport as dead space while search and home rails run gutter to gutter.
- Root fix: one scoped override right after the shared idiom block lifts the cap
  for the two GRID screens only; directory screens (categories, channels, games,
  gallery, party) keep the column measure on purpose because lists read better
  narrow. Prose keeps its own measure through the shared note rule, so captions
  never stretch into long lines.
- Phone tier math checked before shipping: at 390px the old cap was already inert
  (content-bound), and the mobile media query re-measures --card-w and --gutter,
  so the r194 phone plate is byte-for-byte layout-equivalent - no regression owed.
- Plates reviewed PASS: r194-mylist-desk.png (single shelf row across the gutter,
  star chips pressed violet), r194-browse-desk.png (five columns edge to edge,
  chip row above, honest count line below), r194-mylist-phone.png (two columns,
  Library tab active, unchanged by the fix).
- Reference clone reminder: C:\Users\dev\AppData\Local\Temp\dxbi-stremio is gone
  and no URL survives in the ledger, so sheet sections can no longer be re-read
  verbatim; banked DNA in this file is now the only spec source. Future waves that
  need a section verbatim must ask the owner for the clone URL again.

## r195 - secondary screen sweep plus the first-run wall honests up
- Sweep evidence (desk plates, all PASS as deliberate): sources, profile
  manage, add-profile and channels. List-style pages keep their capped column
  on purpose - rows read better narrow than stretched; only GRID screens owed
  the r194 gutter-to-gutter treatment. No code change from the sweep.
- Gate defect proven on fresh-load plates (both tiers): .sc-gate__btn resting
  opacity .5 desaturated every swatch past recognisability and greyed the
  names, so the very first screen a new household sees read as a wall of
  disabled buttons. The sheet quote survives ("the rest sit dim until the
  hand reaches") but the number was ours, not the sheet's.
- Root fix: single declaration in .sc-gate__btn lifted to opacity .8 with an
  honest comment; hover/focus/active already print 1, so the reach gesture
  keeps its payoff. Blast radius: gate buttons only, both tiers re-shot.
- Idioms confirmed while auditing: phone wordmark hiding comes from the
  shared .sc-nav__word breakpoint rule (mobile idiom, not a gate bug); the
  kids smiley tile and dashed Add Profile tile match their sheet comments.
- webshot lesson banked: a stepfile shot name is literal relative to node
  cwd, so two tiers sharing one stepfile write the SAME file - the second
  run overwrites the first plate. Per-tier stepfiles (or per-tier shot
  names) are mandatory whenever one script feeds multiple viewport tiers.
- Plates: r195-sources-desk.png, r195-manage-desk.png, r195-add-desk.png,
  r195-channels-desk.png (sweep PASS), r195-gate-desk.png and
  r195-gate-phone.png (post-fix PASS).

## r196 - Skip Intro pill wave + keyboard-wake latent fix
- Owner split recorded: catalog owns WHERE the opening-title window sits (mock-source item().intro; t01 [34,72]s, t05 [41,86]s; null stays null - no invented intros). Player screen owns showing the door and the one-tap exit: paintTime() is the single painter for clocks, seek fill AND pill visibility (elapsed inside window minus half-second lead); one skip per seating, reset on gotoEpisode and on autoplay-next re-seat because a fresh episode carries its own titles.
- Pill DNA translated from sheet bank: rgba(255,255,255,.1) glass + blur(12px) + border white/.1, padding calc(10px*s) calc(28px*s), radius 999px, bold calc(14px*s). Desktop anchors over the controls bar top edge (controls is already the positioned absolute box - zero new containing blocks, pill rides the same idle fold as its bar). Phone immersive pane (max-width 760) makes controls a full-frame glass sheet, so the bar-top anchor pushed the pill off-screen; override parks it at right calc(24px*s) bottom calc(356px*s), the quiet band between crisp picture and utility duo.
- LATENT BUG found by plate, fixed at root: the root-side wake listeners (pointermove/pointerdown/keydown/focusin) never receive a keydown - its event path runs body-document-window and never through the screen div - so arrow keys moved the optimistic clock behind fully folded chrome and the chrome stayed folded. Both onKey handlers (fixture + hub builder) now call wake() themselves where the keys actually land. Fixture-stage Escape simultaneously aligned to the hub's P9 ruling (first Back folds the chrome, only a second leaves the stage); hub player already owned that semantic.
- Evidence: scripts/r196-skip-desk.png + r196-skip-phone.png show the pill live inside the window with awake chrome; r196-skipdone-desk.png shows pill gone, clock 01:13, seat line "Skipped the intro - landed at 01:13, the story moves on." Plate also caught a scripted STALLED card mid-shot - pre-existing session script, untouched.
- WEBSHOT LESSON (banked): a programmatic el.click() fires only 'click', which is NOT in the wake listener list, so any plate shot after an eval-click click can land on folded chrome. Dispatch new PointerEvent('pointermove',{bubbles:true}) at the screen root immediately before eval-click steps that need visible chrome. Also the recurring transient 'no debuggable page appeared' hit the phone tier once again this round - single retry worked, unchanged advice.
## r197 - desk sweep of the never-shot trio: games, gallery, party
- First desktop plates ever taken of these three screens (phone had been swept at r190, which structurally cannot show width defects). Observed on all three: content hugged the left edge at phone scale while half of a 1246px viewport sat empty - the shared `max-width: calc(1040px * var(--s))` measure (shell.css, grouped with cats/channels/mylist) was capping GRID screens too.
- Root cause and ruling extension, not a new patch: r194 already ruled that directory lists keep a column measure while grid screens span gutter to gutter, but moved only browse and mylist. Games and gallery are grid screens by the same words; they join the uncapped group now and the r194 comment records the extension honestly. Party, cats and channels stay capped because they are row directories - the channels desk plate passed review with this measure at r195, so party inheriting it is consistency, not oversight.
- Gallery grid metric moved from `minmax(calc(220px * var(--s)), 1fr)` (which uncapped would have produced dinky ~127px chips on desk) to the house clamp idiom already owned by the search grid: `minmax(clamp(10rem, 16vw, 13.5rem), 1fr)` - medium photo frames on wide viewports, unchanged phone columns. Games keeps the shared `var(--card-w)` auto-fill like browse, so card metrics stay one owner.
- Evidence: scripts/r197-games-desk.png (six-across shelf, all eight titles reachable, NotInstalled chips visible on the two unbundled ones), r197-gallery-desk.png (five-column mosaic, captions legible), r197-party-desk.png (rows at column measure, deliberate). Pre-fix states showed 2-column and 3-column clusters stranded left with the right half of the viewport empty; plates were overwritten by the verified re-shoot, the before-states live only in this round's transcript.
## r198 - hover synopsis lands in the dwell flyout only (SSOT ruling)

Trigger: standing backlog item "hover previews where they fit our shelves"
(Netflix case study beat). First desk plate of the hover family ever shot
(scripts/r198-hover-desk.png, real CDP mouse move via the webshot `mouse:js:`
step - the first plate to prove :hover state, not just rest state).

Observed on that plate: two hover layers fired together and the synopsis echo
was ugly - wave-17 in-art scrim AND the dwell flyout (hover-preview.js, which
already existed) would both want the prose once sc-card grew a synopsis fact.

Ruling (one source of truth per concept):
- sc-card.js grows a `synopsis` setter as DATA ONLY (no _render wiring): the
  node carries the fact, four local makeCard producers (home/browse/mylist/
  search) pass it through when the fixture or hub carries one.
- The wave-17 overlay stays the INSTANT hint: match, meta, play button. Its
  CSS returns to the pre-r198 single-row flex block verbatim; the interim
  column+desc experiment from the first plate was reverted before commit, so
  history carries neither half-state.
- hover-preview.js is the SOLE owner of hover prose: new `.sc-hpreview__desc`
  slot (components.css, clamp 3 at --t-meta), filled in fill() from
  card.synopsis only when present - same honesty rule as every other panel
  fact. No synopsis fact, no line.

Evidence: scripts/r198-hover-desk.png (flyout shows title/meta/synopsis/
match+rating/Play+Details; hovered card scrim shows one facts row, no echo);
scripts/r198-hover-phone.png (touch tier: querySelector proof that no
.sc-hpreview node exists and overlay opacity is 0; rail renders deliberate).

Not re-swept this round: browse/mylist/search grids were not re-shot; their
change is one guarded pass-through line each. Pre-existing debt noted again:
five local makeCard duplicates wire card fields per screen; consolidation into
one shared factory remains a future wave, not silently folded in here.

## r199 - last unshot screen closed; modal-family audit finds one UA-widget defect

Two coverage gaps closed with pixels, not guesses.

1. Categories DESK plate shot for the first time (scripts/r199-cats-desk.png).
   Verdict PASS, zero code change: capped row-directory consistent with the
   r195 list-screen ruling, honest per-shelf counts, clear title/lede hierarchy.
   With this plate every screen in the shell now has a desktop AND a phone
   plate somewhere in scripts/.

2. Modal-family audit (sc-modal is the single owner; six call sites: gallery
   lightbox, player playback settings sheet x2 variants, detail about-this-
   source, sources configure dialog, profile-manage PIN dialog). Desk plates
   for four surfaces plus phone spot-checks of the two most-touched ones:
   r199-modal-lightbox.png, r199-modal-sources.png, r199-modal-about.png,
   r199-modal-sheet.png, r199-modal-lightbox-phone.png,
   r199-modal-sheet-phone.png. All read deliberate: scrim dims+blurs the bed,
   focus trap lands on the first meaningful control (close when none exists),
   grouped chip rows and fact rows follow house typography.

The one real defect the audit found: native form widgets ignored the dark app.
Chrome paints an UNCHECKED checkbox, form controls and scrollbars in light
scheme unless color-scheme says otherwise; accent-color only tints the checked
state. The sources configure dialog showed a glaring white box on the dark
scrim. Root fix, one declaration: color-scheme: dark in tokens.css :root, the
single owner of :root. Reshoot proves it: r199-modal-sources.png now shows a
dark unchecked box with the brand accent available for the checked state.

Webshot note banked: one stepfile can chain nav+open+shot pairs, so a whole
modal family audits in a single run; close-between-surfaces via sc-modal.close()
eval keeps each plate clean.

## r200 - makeCard consolidation: one item-to-card factory for every screen

Wave goal: banked debt since r198. Five private sc-card build sites had drifted
(browse.js, detail.js like-rail, home.js rails plus reco grid, mylist.js, search.js
inline); r198's synopsis pass-through needed four coordinated edits, proving the
drift cost.

New owner: packages/shell-web/card-factory.js - sole item-to-sc-card wiring.
Exports fmtDuration(min) (house format "1h 12m", single owner after deleting two
byte-identical private copies in home.js and detail.js), cardMeta(item) (honest
parts joined with "·", missing fields omitted instead of printing undefined),
and makeCard(item, opts). Opts: shape 'poster' or 'land' or base (omitted = base
16:9 grid box, no attribute set), rank, now, topClass, star node passthrough;
guarded synopsis/rating/match/progress passthroughs; card.meta always assigned.

Rewires: home rails use shape land for continue, poster elsewhere, rank on top10;
reco grid keeps poster; detail like-rail now gains meta/synopsis/rating
passthroughs (deliberate consistency delta, previously art-only); browse/mylist
keep their star toggle through a local cardFor wrapper passing opts.star; search
wall uses poster shape with the #1 now badge plus top class on the first hit and
house-formatted durations.

Drift bugs fixed by consolidation: (1) browse and mylist printed "undefined .
undefinedm" for hub items missing year or duration; (2) search printed bare "72m"
against home's "1h 12m"; (3) fmtDuration existed in two private copies.

Verification (webshot desk 1280x720 plus phone 390x844 --touch, chained
stepfiles): home 29 cards undef-free; browse grid metas honest ("2024·52m",
"2010·1h 38m") with 24 stars; search top hit carries violet ring plus now "#1",
meta in house format; detail like rail 12 posters now carrying meta; phone mylist
3 saved cards with pressed stars; phone browse metas honest. Phone card meta
stays display:none via the pre-existing phone media rule (shell.css around L2521)
- unchanged by this wave.

Evidence: scripts/r200-home-desk.png, r200-browse-desk.png, r200-search-desk.png,
r200-detail-like.png, r200-mylist-phone.png, r200-browse-phone.png.

Tooling note: webshot.mjs takes steps via repeated --step flags or --stepfile
(path); there is no hash: verb - navigation must be eval:location.hash='...'.
The first r200 run used an invented --steps flag and silently shot an error page;
the corrected runs are the evidence above.

## r201 - type-face truth wave (self-hosted PJS, honest weight ceiling, select clip)

- Discovery that reframed the round: the 'Plus Jakarta Sans' entry in --font/--font-brand was NOT a dead
  phantom - index.html loaded it from the Google Fonts CDN (css2 var range 400..800) since r162. The real
  defect was the opposite: the primary face depended on internet while the house value is self-host/offline
  safety; an offline run silently swapped to the Inter fallback AND lost true 600 (only 400/500/700 there).
- Fix: latin-subset variable woff2 (v12, 400-800, 27348 bytes, wOF2 magic verified) saved as
  packages/design-kit/font/PlusJakartaSans-var.woff2; new @font-face in tokens.css declares it under its own
  family name with font-weight 400 800; the three CDN link tags (two preconnects + stylesheet) are gone from
  index.html. Stale comments in tokens.css and index.html corrected to record the self-host fact.
- Proof: headless run reports performance resource entry PlusJakartaSans-var.woff2@127.0.0.1:8899 (relay
  origin, zero gstatic hits), document.fonts.check('600 16px "Plus Jakarta Sans"') true, body computed
  letter-spacing 0.4px (closes the banked ls .4px adoption item - it was already live at tokens body rule).
  Fallback note: check for 'Scenix Sans' 400 reads false because nothing on screen requests it first; lazy
  load is correct behaviour, files exist on disk and the relay serves them.
- Weight-ceiling honesty: hosted faces top out at 800, so the two font-weight 900 rules (components.css
  .sc-card__badge i and .sc-hpreview__rating i, the yellow IMDb chip glyphs) became 800 with a comment; they
  previously rendered clamped-to-800 anyway, pixels unchanged. Remaining 800 rules are now served exactly.
- Bonus defect found on the settings plate: .sc-set-select had a fixed width calc(192px * var(--s)) which at
  the 1280 tier (~0.577) left ~111px and clipped the longest option label "Fast (Default)". Root fix in one
  owner rule: width auto plus min-width calc(150px * var(--s)); re-shot plate shows the full label.
- Plates committed: scripts/r201-home-desk.png (hero + continue rail, PJS glyphs intact, no regression),
  scripts/r201-settings-desk.png (row titles at true 600 semibold, select label complete).
- Probe artifact noted, not a product bug: an eval counting .sc-card ran ~2.4s after load and saw 0 while the
  shot taken immediately after showed the rails - hub rows land a beat later than the gate dismissal wait.
- Scratch cleanup: the Inter SemiBold woff2 downloaded earlier this round (before the CDN link discovery made
  it unnecessary) was removed again within the same session; tmp-r201*.steps and tmp-r201-last*.png removed.

## r202 - billboard rotation recheck (root cause: harness, not product) + directory desktop centring

Wave: home hero rotation had been "done" at r160 but never re-proven after many rounds of
harness drift; channels and party were also under-swept (first desk plates ever taken).

### 1. Rotation mystery - diagnosed to a harness lie, then proven live

Symptom: three separate probe runs (t+2s, t+5s, t+12.5s) all read active slide 0 with six
dots present; the 9s HERO_INTERVAL_MS clock appeared dead. Diagnosis chain, each step a
measured discriminator rather than a guess:

- DOM probes are per-eval querySelectorAll reads, so they cannot depend on window state;
  act staying 0 across runs was real signal, not runner desync.
- A runner anomaly chased first was my own bug: an IIFE written without its invocation
  parens evaluates to a function object, which serializes as {} - two probes printed "{}"
  because of that, not because the page misbehaved. Plain expressions and called IIFEs
  round-trip fine; noted here so the next reader does not re-chase it.
- Timer-fire probe: document.visibilityState reported "visible" while a plain 1s setTimeout
  sat unfired past its deadline in one run and fired in another - the signature of Chrome's
  occlusion-based background throttling hitting a windowless renderer. webshot.mjs now
  launches chrome with --disable-background-timer-throttling,
  --disable-renderer-backgrounding and --disable-backgrounding-occluded-windows so timed
  behaviour is measured on foreground-tab semantics (foreground users never see that policy).
- The real culprit: this headless build reports prefers-reduced-motion: reduce out of the
  box. home.js billboard() therefore tags itself is-static and schedule() returns before
  arming anything - no timer existed at all, which matched every observation (no clears, no
  reschedules, tagged node still connected at +11s). The harness already owned a --full-motion
  door for exactly this, but an unflagged run silently took the static path, so every plate
  photographed the rare frame instead of the common one. Fixed at the owner: an unflagged run
  now emulates no-preference (the majority real-user state) and prints "full motion is the
  default door now"; --reduced remains the deliberate static proof.
- Proof after both fixes: same stepfile that showed act 0 for twelve seconds now ends at
  act 1 with title "Aadi Anant", and scripts/r202-home-rotated.png shows slide 2 mid-life -
  lime NOW STREAMING chip, fact line, synopsis, Watch Now plus My Library, tick fill on the
  second dot, Continue rail beneath. Auto-rotation is now proven end-to-end, not assumed.

Product code was innocent throughout; the invariant that protects it: any timed UI proof must
run on foreground timer semantics AND on no-preference media, or it measures the harness.

### 2. Directory screens stranded their measure on desktop (root fix, shell.css)

First-ever desk plates of channels and party showed the row list hugging the left gutter at
the 1040px times var(--s) directory measure with roughly half the stage empty - six-plus rows of dead
space reading as a broken page rather than a designed one. Categories shares the same container
rule and would strand identically. r194 had ruled grid screens span gutter-to-gutter while row
directories keep their measure, but nobody had ever said where the capped column sits. Root
fix follows the idiom the house already owns: .sc-search centres its non-grid column with
width min(72rem,100%) plus margin-inline auto, so .sc-cats, .sc-channels and .sc-party now
carry margin-inline: auto beside their cap (shell.css, immediately after the r197 block).
Phone tiers sit under the cap either way, so nothing moves there. Re-shot plates confirm all
three directories compose as centred columns: scripts/r202-channels-desk.png,
scripts/r202-party-desk.png, scripts/r202-cats-desk.png. Residual accepted: a four-row mock
list still leaves vertical air below it; if these lists ever grow, a two-column grid at wide
tiers is the next design move, not a wider single column.

### 3. Phone sweep of the same screens - clean

scripts/r202-channels-phone.png, scripts/r202-party-phone.png and scripts/r202-home-phone.png
show stacked rows with wrapped LIVE chip and action button under the body (the existing
sub-600px row rule), bottom nav intact, TRENDING chip variant on the phone hero. One artifact
noted, not fixed: a flat-gradient poster placeholder on one Continue-watching card is cold-cache
image timing in a fresh profile, not a layout defect - the same card carries real art on the
desk plate from the same data.

### Ledger hygiene notes

- webshot.mjs eval handling was audited during the chase and found correct; the only quirk
  discovered is the IIFE-parens trap above, which is prose knowledge, not code.
- Plate set for this round: r202-home-rotated.png plus the three centred directory desks and
  the three phone shots listed above. Root webshot.png untouched as always.
## r203 - sources/admin composition audit: footer rejoins the single scroller; admin columns centre; phone form basis air removed

Wave scope: the sources/addons shelf plus profile manage/add on desk and phone, settling the deferred "sources two-column" question with plates.

1. ROOT DEFECT caught by a manage plate whose title sat clipped under the nav after navigating from an already-scrolled screen. Desk probe measured window.scrollY 106 while .sc-main scrollTop stayed 0, documentElement.scrollHeight 729 against clientHeight 623, and body overflow hidden propagating to the viewport. Cause: app.js appended the footer as a SIBLING after the height:100% .sc-main (root.append(nav, main, footer, tabbar)), so every route's document equalled viewport plus footer height (~106px); with body:hidden propagating to the viewport the user wheel could never reach that phantom layer, so the page furniture existed only for forced scrolls, and a forced window scroll survived hash navigation because renderRoute reset only main.scrollTop while its comment believed main was the only scroller. Fix at the root in app.js: root.append(nav, main, tabbar) and renderRoute mounts main.replaceChildren(el, footer), so the footer closes the shelf at the end of the well's own scroll content - the wave-17 intent all along; the player and gate keep hiding the node through the existing footer.hidden rule. The stale comment claiming the footer lives under the well was replaced by the r203 ruling. Post-fix probe: winY 0, docSH 623 equal docCH 623, footer rect top 517 inside a 623 viewport after a main scroll, manage title top 55 after navigation. Evidence: scripts/r203-sources-desk-foot.png (footer at the end of scrolled content, wheel-reachable), scripts/r203-manage-desk.png (title intact after nav), scripts/r203-sources-phone-foot.png (phone footer reachable above the tab bar).
2. CENTRING EXTENSION: .sc-sources, .sc-pmanage and .sc-padd share the 1040px cap block but sat outside the r202 margin-inline:auto rule; the pre-fix scripts/r203-sources-desk.png showed the identical left-hug dead stage. The selector list now names all six capped non-grid owners and the r202 comment records the extension, so that one rule stays the single owner of where every capped column sits.
3. PHONE FORM DEFECT: the max-width 760px media block stacks .sc-sources__form in a column, and the child rule .sc-sources__form .sc-field { flex: 1 1 calc(320px * var(--s)) } turned its flex basis into a HEIGHT on the column axis, leaving ~185px of dead air between the Source URL input and the Add source button (first r203-sources-phone-foot.png). A flex: 0 0 auto reset inside the media block restores the stack; the desk row axis never carried the basis-as-height problem.
4. DEFERRED "SOURCES TWO-COLUMN" CLOSED WITH NO SECOND COLUMN: scripts/r203-sources-desk.png shows installed rows carrying a name plus badge line, a meta sentence and three actions; halving the ~525px column would wrap every action row onto two lines. One centred column matches the r202 directory precedent and the vertical air below short lists is accepted there exactly as here. No grid added.

Residual accepted: on short screens the footer now sits right after content with unused well beneath it (manage plate) - honest end-of-content placement rather than a sticky footer; tab bar and hover preview untouched by this wave.
Hygiene: scripts/tmp-r203*.steps scratch removed after commit; the known Chrome flake exit-1 fired twice and the retry-once recipe held both times.
## r204 - player chrome audit: stage height SSOT, screen padding tax, next-pill micro-type floor

Wave pick: player chrome audit on the shipped placeholder/session player (desk 1280x720 tier, phone 390x844 --touch, laggy hub 8898). Navigation recipe proven this round: gate click -> first sc-card -> .sc-detplay -> eval pointermove wake (the webshot mouse verb does NOT wake folded controls headlessly) -> shot.

Path fact pinned by probe: mock-hub item ids carry NO colon, so ?hub=mock demos always take the placeholder/session branch (player.js renderPlayer, seat/note built at L1440); buildHubPlayer (colon-id + hubOn gate at L1339) stays dormant in every demo tier and remains code-audited only. The desk plate's "Seat: 1080p - mock, English - Stereo." plus fixture topbar title confirm the branch visually.

Backlog closures with proof:
- "bottom-right times-vs-fullscreen overlap": NOT reproducible on either tier. Desk rects: dur clock @877,481 (9px tall, seek row) vs fullscreen iconbtn @1200,506 (utils row, 23px band below). Phone: utility duo row y~615, seek clocks y~747 - separate bands. CLOSED on rect + plate evidence.
- buffering / first-frame honesty: PASS. Laggy hub frames r204-lag-warming.png (WARMING UP card: "The mock source is fetching the first segment. Nothing has been streamed yet." + "Starting picture..." pill + 00:00 clock, controls awake inside the idle window) and r204-lag-stalled.png (STALLED card warn-colour + "Buffering..." pill + folded chrome past the 3s stall clock + honest note incl. the one-heal-per-copy disclosure). Stall card top:26% centred placement is the designed anchor (shell.css .sc-player__card), not a defect.

Fixes landed (root-level, single owner each):
1. Stage height SSOT. Base .sc-player__stage was calc(100vh - var(--chrome-top)) while the player route hides the nav on BOTH tiers (body:has pattern at L1952 phone / L2329 desktop) - the subtraction reserved room for a bar that never rendered and stranded a dead bg band under the stage on desktop (probe: stage 568 vs viewport 623 = 55px). Base now declares height: 100dvh once; the phone block's duplicate declaration was removed so the base owns it. Verification probe: stageH == ih == 623 desk, == 844 phone.
2. Screen padding tax zeroed for the player route. .sc-screen keeps padding-bottom calc(var(--gutter)*1.4) for scroll screens; on the player route that taxed the frame box (phone measured .sc-screen/.sc-player 862.14 over an 844 main = 18px clipped/scrollable phantom; desk carried the same tax as part of its bottom band). The existing :has(> .sc-player__stage) exception now zeroes padding-top AND padding-bottom in one global rule instead of per-tier patches.
3. Next-episode pill micro-type floor. The desktop-only pill ran font-size calc(11px * var(--s)) = 6.345px computed (probe) on uppercase letterspaced type - illegible smear beside the fullscreen door, and the sole player element outside the token scale (--t-meta/--t-badge ride the same --s multiplier app-wide and were left alone as a global tokens.css decision). Now max(10px, calc(11px * var(--s))) plus white-space: nowrap, svg floored at max(12px, ...). Verification plate: "NEXT EPISODE" crisp at 10px, pill right of nothing it collides with.

Deliberate non-changes (observations, not defects):
- Type scale: --t-meta 15px*--s / --t-badge 12px*--s in design-kit/tokens.css make every meta line ~7-9px at the desk tier app-wide. Consistent across all shipped screens since long before this wave; changing player-only would fork the scale. Left as-is.
- Phone seat line wraps ("Stereo." orphan): honest diagnostics footer carrying more than fits; tidiness lost to information, kept.
- Orange smear at phone top-left corner: blurred bed art (--sc-bed cover + blur(8px)), not stray chrome; glyph hide rules already cover both tiers (L2143/L2337).
- Phone plate sha unchanged after fix 2 because the 18px tax lived in clipped padding - structural fix, invisible pixels, probe-verified.
- "Playing"/status word floating mid-bed on phone is the r196 parked anchor between picture and utility duo; deliberate.

Plates shipped as evidence: scripts/r204-player-desk.png (full-bleed stage, controls hugging the true viewport bottom, legible pill, stall honesty visible live), scripts/r204-player-phone.png, scripts/r204-lag-warming.png, scripts/r204-lag-stalled.png.
## r205 - resume/seek honesty on the placeholder player

Scope: the fixture-tier player every `?hub=` demo takes (mock ids carry no colon, so the hub branch of renderPlayer stays dormant). Two dishonesties pinned by a baseline sampler run before any edit: (1) the placeholder path never read the localStorage resume store the hub path owns (`PROGRESS_KEY 'scenix.progress'`), so a saved position was ignored and every seating started at zero while the shelf story implied otherwise; (2) the mock script's tail beat ('ended' at wall ~17.4s) rendered "Finished" at position 00:07 of a 52:00 copy - a verdict about the script, not about the position.

Fix, player.js only, core spine untouched. Resume SSOT: named constants `RESUME_MIN_MS` (5000) and `RESUME_TAIL_MS` (10000) now sit next to PROGRESS_KEY and own the two rules once; the hub path's literals defer to them (value-identical swap, behaviour-neutral). The placeholder seeds `elapsed` from `readProgress(id)` under the same rules - under the minimum the saved point is noise and starts clean, within the tail of `durationSec` it is a finish line and drops exactly like the hub drops it - then speaks through the seat line "Resuming at X - this shelf kept your place." Writers: `persistPosition()` fires on pause, on nudge, on seek settle, and in `__scCleanup`, so leaving mid-play leaves the hand's place behind; a true finish drops progress, mirroring the hub's ended drop. Ended honesty: an 'ended' state arriving while `elapsed < durationSec - 0.5` is swallowed - transport stays playing, pulse stays on, card hidden, note says "The scripted beats ran out before the position did - the clock finishes the clip at real speed now." One extracted finisher `finishClip()` serves both roads that may truly end a clip (script tail landing on a full position, or the tick clock crossing durationSec after exhaustion), autoplay-next included. Replay after an end restarts from the top via `restartScript(0)` instead of re-ending instantly on a stale position.

Probes (webshot, desk 1280x720 unless noted): P2a resume loop - seek to 20:00, leave via hash home, re-enter same episode: seeded clock 20:02 plus the resume seat line, proven live. P2b near-end - seek to 51:52, stall/heal beats run, exhaustion note holds the verdict at 51:57, the clock crosses and Finished lands at 52:00/52:00 with the card hidden. P1 regression - stall1/heal/stall2 card flow intact, premature Finished gone, clock keeps running past the old lie point. P4 phone 390x844 touch - honest end plate reads clean.

Decisions recorded: default watching without seeking no longer shows Finished inside demo time - a 52-minute copy with a 17-second script trailer simply does not end yet, and the exhaustion note explains the bargain out loud; honesty over speed. The 'healing' freeze stays as-is (keyframe hold during heal, defensible). The settings clear-cache toast still names profile-scoped fixture progress (mock-source model), a different store from the browser-local one; untouched, noted here so nobody conflates them later.

Plates: scripts/r205-resume-desk.png, scripts/r205-honestend-desk.png, scripts/r205-honestend-phone.png.

Webshot bank addition: the `click:` verb takes coordinates or a `js:` expression returning [x, y] - NOT a selector; a bare selector argument silently clicks NaN,NaN. Nav steps now use the `click:js:` rect-centre pattern for gate, card and detplay.

## r206 - waking the hub tier: deep-link proofs, wake-scope crash, scrub quantisation, resume parity

Wave pick: the hub-tier player that r204 ruled dormant. `buildHubPlayer` had never been exercised by a demo run because every mock item id lacks a colon, so this wave woke it through the real door - a deep link - and proved its whole playback lifecycle plus chrome audit on desk 1280x720 and phone 390x844 --touch against mock-hub 8897. Deep-link recipe proven: the route lives at `#/player/<encodeURIComponent(id)>`, app.js splits the hash and decodes each segment, so a colon-bearing identity survives (`#/player/hub%3Amarker`); the gate button must be clicked first, then `location.hash=` drives renderRoute through the hashchange listener. No fixture catalog row is needed: the builder is self-contained and takes identity facts from the hub seat answer alone.

1. ROOT CRASH found on the first key press of the wave: `ReferenceError: wake is not defined at onKey` on ANY keydown (Space, Escape, arrows, m, f) in the hub tier. Cause was a scope-split ownership violation: `wake` and the idle timer were owned by the buildHubPlayer chrome-idle block, while `onKey` lives inside the wireHubPlayback closure and could not see it; the fixture tier carries its own separate wake and never touched this. Root fix keeps one owner: the wiring literal handed to wireHubPlayback now carries `wake` from the builder ("one wake, one timer - the wiring never grows its own copy"), and both hub onKey call sites (Escape fold, pre-switch) borrow it as `r.wake()`. Proof markers: ended verdict reads Finished with progress dropped; Space at the end replays from the top with no exception; first Escape folds the chrome (idle flag set), second Escape leaves to #/home. The r204 "dormant by accident" ruling is superseded: the builder is woken, fixed and audited.
2. SCRUB QUANTISATION fixed in paintPos. The bar floored BOTH max and value, so a 4s marker copy rendered its Finished frame at 75% played (3 of 4) while the clocks honestly read 00:03 of 00:04 - geometry disagreeing with the word above it. The clocks keep their floor for reading; the fill now carries sub-second truth (max = span, value = min(mediaPos(), span)) because the fill is geometry and geometry must not quantise; step stays 1 so drags still snap to whole seconds. The 'ended' handler now calls paintPos() as well: timeupdate can stop a tick short of the true end, and the Ended verdict pins the fill to the real finish so bar and word agree. Pre-fix plate showed the 75% lie; post-fix late plate shows the fill pinned at the knob head.
3. RESUME PARITY plus a zero-write guard, grounded by a timeline probe (P-h5) before any edit: the throttled tone stream answers rs=0 with an empty buffer until the +26s flood (burst script: 24KB = 1.5s of playback at +800ms, then silence), plays from ~+27s, and its first throttled save lands at ms 121-5139 depending on sampling. Against that truth two gaps versus the fixture tier: (a) the hub path persisted only inside its 5s walk tick, so pausing mid-copy or navigating away could discard up to five seconds of watched position while the fixture tier persisted on pause, nudge, seek settle and teardown; (b) the storage owner accepted ms:0 rows - an errored src seeded `{"hub:t01":{"ms":0}}` that every reader then had to ignore. Both fixed at their owners: writeProgress now refuses a non-positive ms (a zero-position write records nothing watched), and the hub wiring gains `saveNow()` wired to the 'pause' event and called first inside the existing onTeardown block - mediaPos() carries the remux offset, so a resumed copy re-parks its own landing point instead of erasing it. Proof (P-h6): watch past the flood to ct 7.5 with a throttled save at ms 5234; Space parks ms 7557 on the pause hook; leave and return puts the pos clock at 00:07 with element ct 0 (offset honoured), fill at exactly 7.5 of 30, and the resume note line on the facts rail. Recorded ruling: on the throttled copy the 'waiting' event fires within ~200ms of wiring, so the Buffering line outranks the resume sentence immediately - buffer truth beats position truth, per the existing line-order comment; lineFor restores the resume line on the first post-recovery tick. Observation, not a defect.
4. AUDIT rulings on plates: the drifting dark rectangle on marker plates is VIDEO CONTENT, not stray chrome - gen-marker.steps draws a moving block with fillRect((t%2)*150,150,30,20) and the pixel maths matched the encode-time overlay at two sample moments (box at canvas x 165 when the overlay read 3.10s; x 286 when it read 3.91s). The phone plate is internally consistent: fill near 73% agrees with clock 00:02 at shot-time ct ~2.9 (the burned-in overlay lags behind live playback by construction). The error-card plate shows the centred docked card (Try again / Back home) over the honest FAILED_LINE rail with the chrome intact; its right-hand note "The browser held autoplay" appears precisely for copies carrying an audio track, which also explains why the audio-less marker.webm autoplays while proof-copy-1080p.mp4 does not - autoplay policy, not a branch bug.

Plates shipped as evidence: scripts/r206-hub-early-desk.png (playing chrome, full fact rails), scripts/r206-hub-late-desk.png (Finished verdict, fill pinned, replay icon), scripts/r206-hub-phone.png (portrait frame, trio over the picture band, status pill above the scrub), scripts/r206-hub-error-desk.png (honest error card over intact chrome), scripts/r206-hub-resume-desk.png (returned copy parked at 00:07 of 00:30, resume note visible).

Hygiene: tmp-r206 scratch (steps, transcripts, check copy, out pngs) removed after commit. Webshot bank note: back-to-back sequential runs inside ONE pwsh call occasionally fail with "no debuggable page appeared" while a leftover edge child tree holds the fixed devtools port; a Start-Sleep 4 gap held for every pair this round, and the isolated single-run retry remains the fallback.
## r207 - Seek-preview layered honesty: instant clock, earned picture, honest absence

- Diagnosis: seek-thumbs.js painted the time badge and the frame canvas off one sampler path, so on hub copies that can never be sampled (audio-only wav seats, remuxed copies whose currentTime writes never land) the panel stayed visible as an empty grey plate with the clock lagging or missing behind the SEEK_TIMEOUT_MS wall. One owner module, two truths conflated.
- Root fix inside the single owner: the label became instant truth via a setTime() helper called synchronously from hoverAt and the seek input handler; request() no longer writes the label text. The canvas became sampled truth that must earn its plate: build() starts hidden, the first successful drawImage reveals it, and any src change re-hides it (a new copy owes its first pixel again). shell.css gains .sc-player__thumb-frame[hidden] { display: none } because the author display:block beat the UA hidden rule.
- Per-seat outcome: a drawable copy shows frame and clock together; an audio-only or unseekable copy shows the compact time bubble over the bar and never an empty plate; a stall keeps the last honest frame while the clock walks (gen guard untouched).
- Verification, fresh profile per run: desk 1280x720 hub marker deep link #/player/hub%3Amarker probed {dead:false, trialDone:true, box:true, drawn:2, err:""} with canvasHidden false and lab 00:02 while the burned-in overlay reads 2.01s - label and picture agree (r207-thumb-marker-desk.png). Desk slow wav seat probed {trialDone:false, box:true, drawn:-1} with canvasHidden true and lab 00:15: bubble only, no grey plate (r207-thumb-slow-desk.png). Same contract held on phone 390x844 --touch for the slow seat (r207-thumb-slow-phone.png).
- Tier truth recorded: attachSeekThumbs hangs only inside wireHubPlayback; the fixture/mock tier never carried scrub frames, so earlier rounds' mock-tier thumb proofs were hub seats after all. Future thumb work aims at the hub builder door (#/player/<colon-bearing id>).
- Harness lessons: webshot takes its URL positionally (argv[0]); passing --url leaves the browser parked on the Edge new-tab page where every eval reads no-gate/no-scrub and the msn telemetry noise in the log is the tell. A stepfile size: verb overrides launch-time --w/--h, so a phone stepfile must not carry size:1280x720. Back-to-back runs need about 6-10s of settle or the next launch dies with "no debuggable page appeared".

## r208 - Phone gesture layer: double-tap seek with ripple, swipe volume/brightness HUD, tap-toggle chrome, one-time hint

Design-ref L131-140 demanded a phone-tier touch grammar desktop never sees: double-tap either half to seek -10/+10 with a ripple at the thumb, vertical swipe on the left half for volume and the right half for brightness with a live HUD, single tap to toggle chrome, all gated behind pointer:coarse, plus a one-time hint toast. It ships as its own owner module packages/shell-web/player-gestures.js, wired from wireHubPlayback through doors that already existed (nudge, setMuted, wake, ctx.toast), so no concept gets a second copy.

Module shape: attachPlayerGestures({stage, root, video, nudge, wake, ctx, isMuted, setMuted}) returns a disposer; fine pointers get a no-op disposer and stage keeps its default touch-action. A controls guard skips buttons, inputs and the scrub/hud surfaces. Double-tap means same side, under 300ms and 48px of slop, then nudge(+-10) plus a ripple span labelled +10s/-10s plus wake. The single-tap verdict reads an idle-history log recorded by a MutationObserver on data-idle with a 120ms guard: the root passive wake listener answers the same pointerdown - and input bursts carry a synthetic pre-move - so reading the flag live would make a tap read its own wake as awake and fold straight back down. Swipes axis-lock past 14px vertical or 70px horizontal and capture the pointer; the left half drives video.volume clamped 0..1 and unmutes through setMuted(false) when a rise happens while muted, the right half drives a brightness filter clamped 0.3..1.8. A lazy .sc-player__hud card shows track, fill and label and folds after 900ms of stillness. The hint toast fires once via localStorage scenix.gestureHint. Dispose aborts the listener set, clears timers, removes the hud and restores touch-action.

CSS lives beside the player block in shell.css: the ripple is a radial white-gradient circle on sc-ripple-out scale/fade keyframes with a reduced-motion swap to a plain fade; the hud card takes surface2 and ring tokens, a lime fill and a micro label, and its fill transition dies under prefers-reduced-motion. Tokens reused as-is; no new ones.

Evidence, phone 390x844 under --touch against the hub slow seat with a fresh profile per run: coarse gate verified true (stage touchAction none, and matchMedia coarse matches under the emulation); baseline pos 00:00 of 00:30; tap-unfold early and late both idle 0 so chrome stays revealed; tap-fold settles and stays at idle 1; double-tap produced the ripple element, pos 00:10 (exactly +10) and idle 0; a volume swipe from a planted base of 0.5 landed at 0.784 with muted true-to-false and label Volume 78%; a brightness swipe produced filter brightness(1.249) and label Brightness 63%; the hint toast sat in the stack beside the profile toast reading Touch controls ready; the localStorage hint flag read 1. Desktop control run: touchAction empty string, scrub intact, hover-preview debug function present - the module stayed inert. Plates kept: r208-gesture-toast.png, r208-gesture-ripple.png, r208-gesture-hud.png, r208-desk-control.png.

Rulings: gestures attach on the hub tier only this round; the fixture tier owns no media element, so volume and brightness swipes would lie there - backlog note, revisit only if fixture seats ever grow bytes. Two wiring bugs surfaced and were fixed in-run: bare stage and wake identifiers inside wireHubPlayback must resolve through the wiring object (r.stage, r.wake), and the first ReferenceError silently skipped everything below it - paintPos, autoplay policy and the teardown registration - which the dead-gesture probes exposed before the cause was found.

## r209 - the next-up card closes P6; one dead token dies with it

Research ruling first: the design-ref line that called skip-intro and the episode
picker missing was stale. Both already ride the fixture tier - the Skip Intro pill
in the controls row, the Episodes chips sheet in settings, the next-episode pill at
the stage edge. The one piece genuinely absent on both tiers was the centered
next-up card, so that is what this round builds and nothing more.

The card turns prefs.autoplayNext into its visible contract. With the pref off the
clip simply ends, quiet by preference, exactly as before. With the pref on the old
silent seat line plus a 1400ms timer is replaced by an sc-modal titled "Next up":
the picked episode at h3 scale, the catalogued minutes, a live lime countdown, and
two doors - Play now and Stay here. Every exit road resolves through one flag so
onClose cannot double-fire a seat note: expiry re-seats through gotoEpisode (the
single navigation door, clamped, title-card meta included), while Stay here, Esc,
the scrim and the close button all seat the same honest line about staying. A stale
door guard reads the panel open state before acting, because a closed panel stays
in the DOM and a click on it after expiry used to advance twice in proof.

Teardown follows the state: autoTimer is gone, clearInterval(countTimer) replaces
it in __scCleanup, and the desktop title-card meta now rides the picked episode
instead of always episode one.

Token bug fixed in passing: r208 shipped .sc-player__hud-label against --t-micro,
a token that does not exist anywhere in tokens.css, so the label silently inherited
the body size. It now uses --t-badge, the same 12px microtype the ripple span
already proved. No new tokens were added; the card borrows existing scales only,
which is the rule the reference set at L114.

Proof ran on the fixture with the real clock path: gate, settings toggle (matched
by row text excluding the Community Addons ancestor, committed with Save Changes),
seek to the true end, then let the scripted tail land the verdict. Desk plate shows
the card at four seconds left; the Play now door reseated Episode 2 and moved the
title-card meta with it. Phone plate shows the same card wrapping cleanly at 390px;
the Stay here door closed it and seated the stay line. Two proof mechanics worth
keeping: the settings screen commits only through Save Changes, and webshot's final
--out save overwrites any mid-run shot written to the same path - keep them apart.

Hub-tier P6 stays deferred on purpose: scripts/mock-hub.mjs serves only healthz,
/app/v1 and /play identity branches, so hub seats carry no catalog or episode
metadata for a card to read. Backlogged until the hub response can carry the next
identity.

## r210 - P4 scrub closes minus chapters: one preview owner, double gate, one fixture-band ruling

The conformance table still read P4 as optimistic-only painting, so this round completes the scrub row with the contract's missing half: the pointer-following preview bubble. One owner now builds it for both tiers - attachScrubPreview(scrubWrap, seek, noteFor) beside paintSeekFill in player.js - because a bubble that forks per tier would repeat the wave-16 chrome split in miniature. The hovered time is read off the range's own box geometry, the same truth the fill paints, clamped inside the wrap so the glass never hangs off an edge, tabular digits so the number never jumps under the hand. Glass family shared with the skip pill: white/10, blur(12px), one-pixel hairline, --r-card radius.

The gate is enforced twice on purpose: JS refuses to wire listeners unless matchMedia('(hover: hover) and (pointer: fine)') matches at build, and CSS hides the node under @media (hover: none), (pointer: coarse). Neither half can ship alone; the phone proof below proves the build-level gate, not merely the paint rule.

Per-tier notes keep the bubble honest instead of decorative. Hub tier: deliveredSec records the far edge paintBuffered proved from video.buffered, and the note speaks only when the hand points past it - 'Past the delivered band - the hub has not sent these bytes yet.' The band width stays owned by video.buffered alone; deliveredSec feeds the note and nothing else. Fixture tier: the intro window names itself ('Inside the intro - Skip Intro is up here.') and the run-out names the end ('The run-out - the clip ends here.'), both closures over facts the tier already owns.

Ruling recorded: the fixture tier does NOT gain a buffered underlay this round. PLAYER_SCRIPT emits states only - buffering, playing, stall, healing - with no independent fetch-lead fact, so a fixture band would sit permanently equal to the fill: decoration, not truth. The hub band remains the single honest band. Chapters stay deferred: they need per-time metadata we do not carry, and the intro window already surfaces through the skip pill plus the preview note.

Proofs, fresh profile per run, webshot stepfiles: desk plate r210-scrub-preview-desk.png shows the bubble mid-bar reading 23:24 (45 percent of the 3120s span) with its clamp applied; an edge probe at the true bar end returns 52:00 plus the run-out note. Two early probes landed short because 99.5 percent and right-minus-half-pixel still fall below the duration-minus-one threshold - the predicate was right, the test point wrong. Phone plate r210-scrub-preview-phone.png is the negative evidence: built false, mq false, no node in DOM at all. The hub wiring probe caught a real scope bug on first run - ReferenceError scrubWrap is not defined inside wireHubPlayback, the bare DOM-build locals are not in that closure - fixed to r.scrubWrap and r.seek; same disease class as r208's stage and wake identifiers. Re-probe: built true, hidden false, time painted. The hub stub copy is too short to pixel-prove the past-band note (its buffer leads the hover point), so that path ships proven by shape only and is recorded here as such.

Housekeeping in the same commit: the V2-PLAYER-DESIGN-REF.md status table was corrected - P4 upgraded as above, and the P6 and P8 rows were stale since r208/r209 (claiming missing while the gesture layer and the next-up card had landed); they now cite their rounds. Backlog correction: the bottom-right times-versus-fullscreen overlap item is closed twice over (rect audit and the r182 pairwise intersection audit plus later band audits) and leaves the backlog. Webshot lesson repeated: --out must differ from any shot: path or the final image clobbers the plate.

## r211 - seek-from-mid honesty: the drag-to-zero commit that never landed

Standing backlog named seek-from-mid behaviour on healthy sources, so this round walked it with probes instead of eyes and found a real swallow. Chain of evidence first: the first red run aimed identity 'proof' expecting a healthy mp4 seat, and the diagnostic probe returned readyState 0, duration NaN, currentSrc ending absent.mp4 - which looked like fixture rot until the r176-era rulings were read: absent.mp4 is the DESIGNED sentinel (the error-card and held-autoplay case), while the healthy byte seats are marker.webm (audio-less, autoplays) and tone-slow.wav. My assumption was the bug, not the hub.

On the marker seat the red run proved two facts at once: a half-bar aim commits through the element-seek path (currentTime landed at the walked position of the short clip), and a drag ending at exactly zero commits nothing - currentTime stayed frozen at the old spot under a clock optimistically reading 00:00. Cause: the change handler cleared the trailing re-open timer and then bailed on a pendingSeekMs > 0 magnitude test, so the legitimate zero aim died twice over - no trailing walk left, no instant aim allowed.

Root-level fix owned next to pendingSeekMs in the hub wiring: a seekTouched sentinel, set by input and consumed by change. The magnitude gate is replaced by the sentinel, so a drag ending at zero commits exactly once like any other aim, while a bare programmatic value set with no hand on the bar still commits nothing. The fixture tier needed no twin: its input handler commits elapsed immediately and carries no change gate, so it never had this disease.

Green proof on the marker seat: after zeroing, currentTime 0.00, clock 00:00, and the seat line reads 'Seat: 00:00 - moved on the seated copy.' Plate r211-seek-zero-desk.png shows the burned-in encode-time overlay reading 0.10s in agreement with the walked-back clock - picture and label tell one story. By shot time the chrome had folded per IDLE, so the plate carries the picture evidence only, and that is recorded as such rather than dressed up.

Harness lesson recorded: headless runs do not guarantee natural playback advance on every seat, so commit proofs must discriminate through currentTime probes after dispatched input/change events, never through elapsed wall-clock waits - the first red run burned two cycles waiting for a clock that was never going to move on its own.

Backlog corrections this round: shelf hover previews (r178 dwell-gated enlarged tiles over every rail) and Top-10 prominence (the r176 row plus the r184 optical word-spacing fix) were already closed and leave the standing list; the stale-list habit is itself noted here so future rounds re-verify before trusting the backlog copy.

## r212 - Next-up panel ka owner extraction, dono tiers par live
P6 ka hub tier bhi complete. Fixture player ke andar local ban hua sc-modal + countdown + resolvedNext flag ab module-level owner `buildNextUpCard()` hai: ek hi panel body (title line, meta line, countdown, Play now / Stay here buttons) aur ek hi exit-bargain (open() ek baar resolve hoti hai, onClose sirf tab jab koi road na chui ho). Fixture tier apne paas sirf words aur roads rakhta hai (gotoEpisode(epIndex+1), STAY_NOTE seat line); hub tier apne words aur roads le kar aaya (hash deep-link `#/player/<id>` re-seat, stay hone par honest seat line). Do parallel branches nahi - decision table ka owner ek hi jagah.

Hub metadata contract sach bola: scripts/mock-hub.mjs ka play branch ab playlist order follow karta hai - marker copy ko `intro{start:0,end:1.5}` aur `next{identity:'hub:slow-tone', title, durationMs}` milta hai; slow-tone ko intro window milta hai par next nahi (catalog ka honest tail). Player side: skip pill `.sc-player__skip` controls me rebuild hoti hai, show window `[start-0.5, end]`, click par `aimAt(round((end+0.5)*1000))` aur seat line me landing clock bolta hai; paintPos har tick par pill ka hidden state update karta hai; video `ended` par agar `target.next.identity` string hai to shared card khulta hai.

Proofs (headless, real bytes):
- Hub pill pre-click: `preClickSkipHidden:false` pos 00:00; click ke baad seat `Skipped the intro - landed at 00:02, the story moves on.` aur pill `hidden:true`.
- Hub end-to-end: currentTime 3.6 force + play -> ended -> card open, line `Up next on the hub: Slow tone stream - Ep 2`, count `Re-seating in 3s`; Play now -> hash `#/player/hub:slow-tone` -> seat dobara negotiate hui.
- Fixture regression: `scenix.prefs` me `autoplayNext:true` seed karna pada kyunki DEFAULT_PREFS me ye false hai (r209 ka proof pref toggle se pass hua tha). Seek 40 -> pill visible pos 00:41; PLAYER_SCRIPT ka dry beat (~17.2s session playback ke baad) -> finishClip -> card `Episode 2 of 6: The Great Grand Superhero - Episode 2`, count `Re-seating in 4s`; Play now -> seat `Episode 2 of 6 ...` pos 00:00.
- Plates: repo root par r212-nextup-hub.png aur r212-nextup-fixture.png - dono par wahi owner card, sirf words tier ke apne.

Anomalies jo is round me suhave:
- Shell ek hidden sc-modal pehle mount karta hai, is liye `document.querySelector('sc-modal')` shadow modal deta hai; proof selectors ko `dataset.open==='1'` filter lagana pada (fixture run me n=2 observe hua).
- Fixture ka ended natural wall-clock se nahi aata: seek-to-max ke baad bhi scripted stalls/heals beech me aate hain, is liye full script budget chahiye. Chhoti waits ne ise regression bana diya tha.
- webshot ka `no debuggable page appeared` do baar back-to-back aaya; manual Edge probe (port 9224, fresh dir) 1s me up aaya, phir retry pass - transient harness flake, code defect nahi.
- `Select-Object -Last N` ne baar-baar pehle evals ka nizaaf kiya; multi-probe runs me sab kuch ek JSON eval me simulate karna parta hai.

## r213
- Phone seat-row legibility fix (shell.css phone tier): the absolute-positioned seat line carried `font-size: calc(12px * var(--s))` inside a 45%-wide box; at phone scale (--s = .72) that computed 8.64px and wrapped "Seat: tone-slow.wav - negotiated by the hub." into an orphan tail ("the hub.") hugging the bottom edge. Owner rule now: max-width 62%, `font-size: max(10px, calc(12px * var(--s)))` (same floor idiom as the skip-intro pill svg sizing), line-height 1.35, text-wrap: balance. Comment above the rule records cause vs symptom. Probe: before fs=8.64px w=176 h=22 two-line orphan; after fs=10px w=237 h=14 one balanced line; plate r213-seat-phone.png. Desktop untouched: the rule lives inside the @media (max-width: 760px) tier; desk keeps the base rule plus the footer-group block under min-width: 761px.
- Fact/note/audios stay display:none on phone tier (unchanged): the seat line is the single honest carrier there, which is why the fix targets only its type and wrap.
- Visibility diagnosis (ops, no code change): GitHub default branch `main` is an unrelated public lineage - 10 commits from its own "Initial public commit", no merge base with v2, different layout (app/, hub/, design-system/, macos/). All round work lives on `v2` (926 commits ahead at diagnosis; tip e10f767 pushed same day). Headless `git credential fill` yields no token on this machine, so the default-branch flip via API was not possible; owner can flip in repo Settings or green-light an unrelated-histories merge of main into v2.
- Live-app freshness proven end to end: served player.js contains buildNextUpCard x5 and the skip-pill class, Cache-Control is no-store, no service worker is registered, and the single static server (node scripts/serve.mjs --port 8899) roots at the v2 checkout. Port 8898 is the lag variant mock-hub, 8901 an r158 leftover slowhub; neither serves app bytes. The home line "Mock fixture rows - hub not answering." is honest diagnostics, not a regression: mock-hub answers only /healthz, POST /app/v1/play and media routes - there is no shelves route by design, so home falls back to fixtures and says so.

## r214 - P9 focus-ring proof walk + modal-layer clamp

Proof walk for conformance row P9 ("v2 player desktop focus-ring proof", remote-first across
all tiers). The focus manager already existed as one owner - packages/design-kit/focus.js,
installed once at shell-web/app.js boot - so this round proved it live and fixed the one real
gap the walk exposed.

Proven on plates (root, untracked):
- r214-focus-home1.png - first arrow key puts the violet ring on the nav logo tile: keyboard
  entry works from a cold load.
- r214-focus-home2.png - spatial Right then Down walks the ring Home link -> Watch Now pill:
  nearest() quadrant search works outside any modal.
- r214-focus-player.png - chrome revealed by focusin, ring rides the centre play circle; the
  next-up card stacking over the player is the normal end-of-clip state, not a defect.
- r214-focus-modal.png / r214-focus-clamp-right.png - sc-modal opens Playback settings, its
  open() round-trip auto-focuses the first control (Hindi - Stereo chip wears the ring), and
  ArrowRight steps to English - 5.1 inside the same layer.
- z-audit: .sc-focus-ring sits at z 400, above nav 200 / toast 300 / modal 350-tier layers;
  only the retired post-boot splash (500) outranks it, so the ring paints over every live
  surface including open modals.

Defect found and fixed (root level, one owner):
- Spatial nearest() ignored modal stacking. With Playback settings open, ArrowDown sent the
  ring to Play now on the next-up card hidden BEHIND the scrim - the ring escaped the surface
  the hand was touching (probe evidence: active element moved out of the sheet while both
  modals stayed op 1 and open). sc-modal already enforces this rule for Tab; arrows now defer
  to the same stacking order via topOpenModal() in focus.js: candidates are restricted to the
  last-opened sc-modal[data-open="1"], and with a modal up but no in-layer target the ring
  holds still instead of teleporting to a covered layer. With no modal up nothing changes.
  Blast radius: design-kit focus.js nearest() only; every tier inherits it; the rail card-step
  branch in onKeyDown stays unclamped on purpose (carousel semantics predate modals and modals
  rarely cover rails).
- Re-proved deterministically on hub:slow-tone (30s seat, no next-up countdown): ArrowDown
  keeps the ring on Hindi - Stereo with an identical rect, ArrowRight advances to English - 5.1
  (r214-focus-clamp-right.png).

Environmental note, not chased further:
- On the hub:marker seat the next-up auto-take countdown (~4s after clip end) races any
  remote-first proof window. Interleaving runs produced intermittent all-black capture frames
  (ring visible, page background only) while every DOM probe stayed sane - open flags, ancestor
  opacities, inline styles and the ring target. Headless compositor drop around the take/
  navigate moment is the working theory; moving the proofs to the slow-tone seat removes the
  race entirely, which is why the shipped plates use it.

No other code change needed: FOCUSABLE exclusion of inputs/textareas (r192 ruling), the glide
motion token, theme-sdk focusColor mapping and the UA-outline retirement were all verified in
place during the audit.

## r215 - phone microtype legibility-floor audit + systemic fix

Systemic audit of the r213 finding (seat-row type computing below a legible size once --s
shrank it to .72 on phone). Method: phone walk (390x844, --touch) over seven routes - home,
browse, mylist, search, settings, detail/t01, player/hub:slow-tone - probing every rendered
leaf text node and recording computed font-size below 10.5px.

Census BEFORE (phone, --s = .72): worst offender sc-tabbar__label at 7.2px (the primary mobile
navigation itself), then an 8.64px cluster - card overlay match/meta lines, nav chip avatar
letter, footer wordmark, settings cache scale labels, detail techchip, player eyebrow, state
word and both transport clocks; plus inline rem calcs down to 0.6rem*--s = 6.9px on card
badges and hover-preview rating ticks. Detail sechead/pname/title sat at 10.08px (above the
chosen floor, left alone).

Fix (root level, one owner for the value): tokens.css gains --fs-min: 10px beside the type
scale, and every rule that could compute under it defers via max(var(--fs-min), calc(N *
var(--s))) - the same idiom r213 used locally on the seat row, now system-wide:
- tokens.css: --t-badge floored (covers stateword, footer word, chip avatar, card overlay
  match/meta, hover-preview rating base in one edit - single source of truth).
- shell.css (12 rules): detail techchip/infolab/gchip/tile, player preview-note, both eyebrow
  tiers, both phone-tier clock overrides, titlemeta, settings cache scale, tabbar label.
- components.css (3 rules): card badge + its IMDb-style tick, hover-preview rating tick.
Blast radius: type sizes only, phone tier moves; desktop --s = 1 keeps every base >= 10px
unchanged except the two 9.6px rem calcs which rise to 10px by design (global floor). Badge
pill geometry still scales with --s; 10px text centers inside the 15.5px phone pill without
overflow on the plate.

Census AFTER: zero rendered text nodes under 10px on all seven routes (probe threshold <10).
Plate: r215-microtype-phone.png (mylist, tabbar labels Home/Search/Library/Settings legible
where they computed 7.2px before). NOT touched: fact/note/audios stay display:none on the
phone tier (r213 design ruling); layout/space tokens keep pure scaling - the floor guards
legibility, not density.

## r216 - Streaming honesty under real latency: root cause plus full-chain proof
- Scope: anchor 1's honesty chain on the --lag 2500 mock hub. Investigation round; the product code needed no change because the stall was real, not fake.
- Verified chain (390x844 walk, 500ms logger): t=0.5s Negotiating / "Asking the hub for a copy..."; t=2.0s Buffering / "Buffering the copy the hub handed over."; t=5.0s Stalled / "This copy is stalling - holding the frame while the hub keeps working."; t=28.0s Playing / "Playing the hub copy." with rs=3 and 30s buffered. Plates r216-stream-stall.png and r216-stream-play.png at repo root.
- Root cause of "readyState stuck at 0": shapes matrix on detached video elements (wav and webm, 206-with-content-length and chunked): any response still INCOMPLETE with an open socket never feeds the headless Edge demuxer - primer at commit stalls, trickle stalls, silence-then-burst stalls - while a body completing in one piece parses fine even after a silent gap, and a complete body on an open socket parses too. A CDP Network trace proved the burst reaches the renderer network stack (RES 206 plus DATA +24000) while element events stay zero, so the gap is pipeline-side, not transport-side and not player.js (a minimal bare page stalls identically).
- Consequence: the mock-hub throttle script was honest but undocumented. The slow-branch comment now carries this ruling (no write at header time; the 26s flood completes the range and doubles as the recovery beat). A primer-at-commit experiment was tried, disproven by the matrix, and reverted.
- "healing" CARD_KIND is NOT dead code: mock-source fixtures set state "healing" on two scenario rows and the player consumes them through CARD_KIND and the phase-word fallback. Kept as-is.
- Reduced-motion proof-set row closed: same stepfile run with and without --reduced shows 8 running animations normally versus 0 under the flag; plate r216-reduced-phone.png. Conformance section 5 gained the streaming-chain bullet and a proved note on the reduced-motion bullet.
- Proof-infra lesson: mid-walk plates need a wake (mouse verb about a second before each shot); idle-hide leaves the immersive stage painted bare, and three "plates" from different phases shared one sha256 until noticed.
- Cleanup: tmp r216 scratch deleted including packages/shell-web/tmp-min.html; shapes servers on 8902/8903 stopped; serve 8899 and hubs 8897/8898 kept alive for later rounds.
- Files changed: scripts/mock-hub.mjs (comment only) and docs/V2-REF-CONFORMANCE.md (section 5 bullets).

## r217 - Community addons gate: from decorative toggle to one consumer path
- Gap found: the communityAddons preference was written by Settings and read by nobody; the Sources community directory, its Install buttons and the discover listings all behaved as if the toggle did not exist. One source of truth restored at the root: createAddonAdmin now takes a prefs accessor (app.js passes the community flag) and the port owns the gate - communityDirectory answers an empty list plus an honest off-note while disabled, installCommunity refuses with community-disabled, and discoverListings stops publishing third-party rows while vetted rows keep their shelf voice.
- Settings default flipped to opt-out semantics so a profile that never touched the pref keeps the directory visible; only an explicit false turns it off.
- Honesty bug caught by the proof plate's toast: the save handler ran resnap() before computing the changed-key diff, so every save toasted "Nothing moved since the last save." even after real edits. The diff now runs before resnap and the toast names the changed keys.
- Proof walk on desktop 1440x900: fresh profile shows the toggle checked; OFF plus save leaves Sources with zero directory rows, the off-note, zero install buttons and discover rows dropping 3 to 2; ON plus save restores 3 rows, 1 install button and 3 discover rows. Both saves toast "Changed: communityAddons.". Plates r217-community-off.png and r217-community-on.png at repo root.
- Probe lesson: sheet row labels are h3 nodes; the first finder searched only span/label/div and reported notog, so DOM probes must enumerate tags case-insensitively instead of guessing wrappers.
- Files changed: packages/core/mock-source.js, packages/shell-web/app.js, packages/shell-web/screens/settings.js.

## r218 - All-route regression sweep plus desktop streaming-chain parity
- Insurance sweep after the r215-r217 edits: desktop 1440x900 and phone 390x844 walks over home, detail, player, search, sources and settings. All twelve plates render deliberate content - the empty search state shows its heading, field and hint, and the settings streaming pane keeps Community Addons checked on a fresh profile in pixels - and neither run logged an exception.
- The desktop lag-hub walk on port 8898 repeats the phone story from r216: the state-word history logs Negotiating near the 85.6s mark, Buffering by 105.6s, Stalled from 145.5s through 345.5s, then Playing at 365.6s, and the stall plate carries the STALLED chip with its honest narrative and facts row. Streaming honesty is now proven on both tiers, closing the parity claim for the buffering and first-frame anchor.
- Files changed: docs/parity-dxbi.md (ledger only; proof plates r218-lag-stall.png and r218-lag-play.png stay untracked at repo root per standing practice).
## r219 - Live subtitle layer on both player tiers

The sheet promised subtitles since r161 but neither tier painted a frame of caption ever. This round makes the cue layer real, one owner per concept: `CUE_POOLS` in player.js holds the two mock caption tracks (en and hi, five-beat cycles), `attachCueLayer(stage)` builds the single `.sc-player__cues` pill owner, and `cueKeyOf(track)` bridges the ISO-639 codes the two sources speak (fixture en/hi, hub eng/hin) onto the pref vocabulary the settings pane already owned. Fixture tier keeps its select widget and now seeds from `prefs.subLang` on mount and repaints on every clock tick; hub tier gains real chip rows (Off plus one chip per track) in the playback sheet, writes the choice back through `savePrefs`, and seeds once from the stored preference when the stream starts. The paint call rides the existing timeupdate handler so the captions advance with the media clock, not a second timer. Preference writes spread the loaded object because savePrefs replaces whole; the seeded path learned the same discipline this round. Shell CSS owns the pill geometry (bottom offset above the transport cluster, language-keyed visibility) and nothing else. Proven both tiers: desktop fixture mid-caption plate and phone fixture plate from the walk, plus the hub sheet plate showing the new chip rows live.
## r220 - Ring alignment, pinned rail, de-boxed columns, and a real quality ladder

Four gaps closed in one round, each at its root cause, each with fresh webshot proof plates.

### A. Focus/hover ring rejoins the theme (design-kit)
`components.css` card-hover inset white dropped from .85 alpha to .38; `motion.css`
`.sc-focus-ring` box-shadow now mixes `--focus-ring` 34% transparent instead of a raw
bright band. One source of truth for the ring stays in focus.js logic; only its paint
was out of step with tokens. Proof: r220-ring-hover.png - the hovered continue-watching
card carries a soft indigo inset, no longer a harsh white frame.

### B. Detail rail is truly fixed on desktop (shell.css)
Desktop `.sc-drail` moves to `position:fixed; z-index:20` and `.sc-detail__page` gains
`margin-left: calc(80px * var(--s))`, so the logo rail no longer scrolls away mid-page;
phone tier (<=700px) keeps it static with zero left margin because phone detail lives
under the bottom nav. Nav already hides on detail routes, so no collision path exists.
Proof: r220-detail-rail.png - deep scroll shows the full-height rail pinned while content
flows beside it; r220-phone-player-era phone detail shot confirms full-width phone layout.

### C. Home columns stop pretending to be panels (home.js + shell.css)
The three under-rail columns lose their padding/background/border/radius - a column is a
list with a head, never a container fighting the page. The dead colB "more" note becomes
three named channel preview rows (`Spice TV`, `Cinema One`, `Field Notes`, each with its
now-title or an honest Off air) plus one `All N channels` button reading the live count.
Dead `.sc-home__more-note` rule deleted. Proof-run follow-up fix, same round: with panels
de-boxed, `space-between` pinned every meta/count at the far right of a wide grid track
and read as a detached second list; `.sc-home__more-link` moves to `flex-start` so counts
sit beside their names. Proof: r220-home-columns.png.

### D. Player gains a Stream-quality ladder over a real hub contract (player.js + hub-source.js + mock-hub.mjs)
- `selectedQuality` state seeds from the seat (`quality.applied` or auto). The gear sheet
  grows a STREAM QUALITY group after Subtitles: Auto plus every band the seat says it
  serves, chips identical to the audio pattern, aria-pressed against selection. Picking a
  band closes the sheet and re-negotiates at the current playback point through
  `reOpen(posMs, {quality})`; hub-source forwards `body.quality` (coalescing key includes
  it) and a non-200 comes back as `{refusal: status}`. When the answer carries no quality
  facts the sheet says so honestly instead of drawing empty chips; `sheetGroup` gained a
  fourth `hint` parameter because its third slot only renders when chips are absent -
  caught by the first proof run where the Auto-explainer silently vanished.
- Mock hub now answers tiers for real: plain fixture ids resolve to a band (auto seats
  1080p), serve `/proof-media/tier-<band>.wav` with an honest 30s duration (was borrowing
  a 98-minute claim), burst 24KB at 800ms then complete the body by 5s/12s/20s per band -
  keeping the r216 rule that an incomplete media response never feeds the demuxer. Seats
  carry `quality: {asked, applied, offered}`; marker/slow/silent identities keep their old
  behavior untouched. A `dead` identity now has its own door: `absent.mp4` copy name, zero
  offered bands, refusal-style seat rather than a silent fake success.
- Product change, deliberate: before this round the default player seat pointed at a
  media URL the mock did not serve, so plain fixtures opened into a stall card. Now they
  open into a playing 30-second tone copy - the first frame is real everywhere.
- Known observation, deliberately not touched: the pre-existing slow branch still skips
  one byte per window (`sentTo + 1` where pump returns one past the last written byte);
  the new tier code uses `sentTo` correctly. Behavior baked into r216-r219 proofs; a later
  round can align it without visual drift.

Proof evidence beyond plates: server probes answered auto->tier-copy-1080p.wav dur=30000
applied=1080p, 480p ask -> correct url/quality block, dead -> absent copy + zero offers,
marker unchanged; Range GET came back byte-exact `bytes 100000-109999/480044`. Client run
log: default seat `src=tier-1080p.wav t=0 paused=false`; after clicking 480p the video
re-seated at `tier-480p.wav?start=1694..2135` (offset honored, dur 0 while streaming -
the r216 contract visible in the wild); reopened sheet reads
`pressed:Hindi - Stereo,Off,480p`. Phone proof rerun with a 7s settle shows
`t=2.1 dur=30 paused=false readyState=4` and a PLAYING badge (r220-phone-player.png) -
an earlier 4s settle caught honest initial buffering, which was correct but weak evidence.

Operation note: two webshot runs fired in parallel this round and the second Edge hung
until killed - the serial-run discipline stands; do not overlap browser runs.
## r221 - regression sweep of the unproven routes; mid-playback seek proven; games/gallery vertical rhythm root-fixed

- Sweep: one serial webshot run walked browse, search, mylist, settings, sources, channels, games, gallery and party over hash nav with a window error/unhandledrejection collector riding along; the final eval returned `[]` - zero JS errors or rejections across all nine routes. Evidence plates sat in tmp/r221-*.png; the promoted subset lives at the repo root.
- Three suspicions settled with DOM probes instead of plate squinting:
  1. Channels "Now:" lines and the party "mock membersin" line LOOKED glued at preview scale. textContent probes proved U+0020 present everywhere (`"Now: Little Fockers - on now until 21:30."`, word-spacing 0px, letter-spacing 0.4px; party.js L60 builds one template with real spaces). The glued read was letter-spacing plus the 0.79x downscale - a reading artifact, not a defect. Sources, channels and party stay untouched.
  2. Browse hover anchoring: elementFromPoint(700,400) resolved to t02|Little Fockers, the hpreview panel title matched, and the grid enumerated t01..t06 in catalog order. A row-1 card flips its panel upward and place() clamps it to y=12, so the panel covers the hovered card's own caption; the "Dil Se under the ring" sight was t07's row-2 caption showing past the panel edge. Hover previews anchor where they claim.
  3. Settings showed a one-frame gray "..." ghost above Streaming Settings in the sweep plate. A fresh-state probe at that point found only structural ancestors (nav/main/section), no leaf text node. Logged as an honest cosmetic ghost - seen once, never reproduced, not chased.
- Mid-playback seek PROVEN, closing that backlog item: a step script set the real .sc-player__seek range to 50% and dispatched input then change. Post-wait state read `{t:16.4, dur:30, paused:false, pos:"00:16"}` - the 15s target plus ~1.4s of natural drift during the wait, playback continuing (not pausing), and the optimistic clock repaint live. Honest caveat: synthetic events exercise the handler path, not OS pointer drag geometry.
- One real defect fixed, pre-existing since wave 11 and surfaced by this sweep: the games and gallery roots were plain blocks while every directory screen breathes through the flex-column 18px rhythm, so their title-row, note, status and grid stacked flush - the games desk plate read as "pair." fused onto the tap-hint baseline, tiles pressed against the last prose line. Root-level fix in shell.css: `.sc-games, .sc-gallery` join the same column rhythm; widths keep their existing owners (the gutter-span and cap rules around it are untouched), and both roots contain only stacked blocks, so nothing reflows sideways. Proof plates r221-games-rhythm.png and r221-gallery-rhythm.png show the spaced rhythm matching the sibling screens.
- No other regressions: search and mylist keep their deliberate empty states; sources still ships four honest cards with the dead Old Satellite Mirror badged; games counts 8 games with 6 in-local-bundle and 2 Not-installed chips telling the truth; party renders three lobby rows with working Join affordances. Pending owner answers (r220-D Server pane persistence design questions, r220-E addons screen file share) unchanged and non-blocking.
## r222 - phone-tier regression sweep after thirty rounds of desktop-heavy work: ten routes clean, zero code changes needed

- Why this round: r192 through r221 shipped mostly desktop-side changes (home columns, detail rails, quality ladder, hover previews, games/gallery rhythm) while the last full phone pass was r190. The standing goal line "every screen looks deliberate on desktop AND phone" demanded re-proof before anything new ships on top.
- Method: one serial webshot run at 390x844 with --touch walked home, detail, player, browse, search, mylist, channels, games, gallery, sources and settings over hash nav; a window error/unhandledrejection collector rode along and the final eval returned `[]` - zero JS errors or rejections on the touch tier. Plates in tmp/r222-ph-*.png; promoted subset at the repo root.
- Verdict per screen: home renders the hero card, WatchNow pill, continue-watching row with progress bars and the shelf toast over the bottom tab bar; player shows now-playing chrome, transport cluster, PLAYING status card, live seek clock and the honest seat diagnostic; browse is a two-column grid with wrapping genre chips and an accurate count line; search and mylist keep their deliberate empty states; channels stacks four live cards; games and gallery show the r221 column rhythm holding on the narrow viewport - the fix generalized instead of regressing; sources wraps its action pills cleanly under verified/dead badges; settings keeps full-width controls with a horizontally scrolling tab strip.
- The detail route deep-linked to hub:tt0133093 and painted the wave-12 refusal page ("No answer for ... That is a fact, not a crash."). Verified as designed behavior, not a defect: no mock-source item carries that id anywhere, the player synthesizes meta for it on its own path, and detail.js L65 owns exactly this miss state. An honest door working as built.
- One naming question chased to ground because the phone player diag read differently from earlier desktop notes: the seat's display fileName is `tier-copy-<band>.wav` (mock-hub.mjs L118) while the stream URL on the wire is `/proof-media/tier-<band>.wav?start=...` (L152), which the hub serves by riding the tone-slow.wav bytes under the requested name (L176-181) - so no tier files exist on disk and none are missing. GET on the wire name returns 200 with 480044 bytes, matching the honest 30s 8kHz mono claim; GET on the display-only name 404s and nothing ever requests it. Both names are truthful at their layer; left untouched.
- Net: verification round, zero source diff, zero regressions found. The phone tier stands cleared on top of r221.
## r223 - Player overlay ergonomics: measure first, then four fixes
Sweep order: target geometry, hit zones, labels, keyboard discoverability, short-height clipping, the factsrow overlap report.

### Measured (hub tt0133093, desktop 1886x983)
- Transport: back10/fwd10 40x40, pause 73x73, utils icons 36x36, header gear/info 25x25; seek input 772x5 sitting inside a `.sc-player__scrub` band 22-24px tall. The 5px strip lived inside a ~23px designed row: everything off-strip was dead for click-to-seek.
- hintNodes=0 across the whole player chrome - zero affordance for Space/arrows/m/f/Esc.
- 1280x500 sweep: hits=[] clip=[] - short-height layout closed with evidence, no change needed.
- Pause focus ring: visible and usable, left as-is.

### Two reports that dissolved under measurement
- Factsrow "overlap": rects say gap >= 17px everywhere; the glued look is letter-spacing plus plate downscale. No change shipped; recorded so it does not get re-filed.
- "Two gears open one sheet": intentional per the existing design comment (the corner door opens the same sheet as the gear). Kept - but the two buttons carried separate label literals, unified this round below.

### Shipped (screens/player.js + shell.css)
1. attachScrubPreview listeners retargeted from the 5px input to the wrap - the whole designed band now wakes the preview; geometry still reads the seek rect, hover math unchanged.
2. New shared owner attachBarJump(wrap, seek): pointerdown anywhere on the band jumps, pointermove drags, lift dispatches change. Synthetic input/change ride the existing narration path (input paints fill and the optimistic seat line; change fires the hub reopen). Hub stage and fixture tier both call it - one owner, two tiers. Presses landing directly on the input are skipped by an e.target===seek guard, so the native path keeps its own behavior.
3. `.sc-player__iconbtn` gains position:relative plus an invisible ::after apron at inset calc(-4px * var(--s)): every small icon gains WCAG target headroom without growing a visual pixel. Post-patch computed probe: apron absolute, button rects still 40x40 / 36x36 / 25x25. No prior ::after collision on the class.
4. settingsLabel constant now feeds both the corner subtitle door and the topbar gear - doorsWithOneName:2 measured after the patch.
5. Keys-hint toast, once per profile, fine pointers only: "Keys are live here / Space play or pause, arrows ten seconds, m mute, f full screen, Esc back." Flag scenix.player.keys.hint. Placement bug caught during verification: the first cut sat at the wireHubPlayback tail behind three data awaits (getDetail/getStreams/getChannels); an arrival probe showed the teardownExtra cleanup closure still installed at +4.8s while the flag stayed null. Moved into the synchronous buildHubPlayer mount path - the note belongs to arrival, not to whichever playback fetch finishes last. Final probe: flag "1", toast string present at about +2.1s.

### Evidence trail
- Desktop mid-band click at y=862 (inside the band, below the old strip): seek value 0 -> 19s and seat line "Seat: tier-copy-1080p.wav - re-opened by the hub." - native hit-test, optimistic paint, and hub narration proven in one chain.
- Phone 390x844 touch run: matchMedia fine=false, hint flag stays null (touch never pays for keys it cannot press), touch-typed pointer burst moved 0 -> 15s.
- node --check clean after the final move.
- Plate: r223-keys-toast.png shows the toast over the seated stage.

### Process notes
- NCI attempt: the search route answered [404] "repo root is not registered to a Pegify workspace" - a failure shape new beyond board row 5074's 503s. Fell back to targeted source reads; grep/read against explicit v2 paths worked throughout.
- Ledger near-miss: this entry was first appended to docs/PORT-LEDGER.md (a small porting-rules doc) before the mix-up was caught; PORT-LEDGER.md was restored from git and the entry re-appended here, the real round ledger since r001.

### Carried forward
- Four design-export HTML files landed in Downloads on Dec 22: "Stremio Design Ecosystem" (62KB), "Addon Community" (21KB), "My Library" (16KB), "Interstellar" (10KB). The Addon Community export is the reference r220-E was waiting on.
- Release tag plus notes is the next candidate. r220-D prefs persistence still awaits owner answers; r220-E can now proceed from the export instead of waiting on a paste.
## r224 - Addon Community screen recovered from design export 51b20d21

**What landed.** The 15th shell screen: a working addon directory rebuilt from the recovered design sheet (design-51b20d21*.html). Route #/addons is now first-class furniture: nav pill link between Browse and My list, fifth tabbar stop (Home/Search/Addons/Library/Settings - five stops verified to fit 390px), footer link, activeStop mapping. New screens/addons.js renders it; icons.js gains four stroked glyphs (film/tv/check/sparkle); mock-source.js ADDON_FIXTURES grows from five thin rows to eleven catalogue rows (six new: Torrentio as the featured row, Cinemeta, OpenSubtitles, YouTube Plus, Twitch Live, IPTV Streams) and communityDirectory()'s projection widens additively with version/installs/kind/art/glyph/featured - sources.js stays a valid consumer because the entry set (!vetted rows) and every pre-existing field are untouched.

**Fidelity notes (design -> build).** Kept: h1 plus Official & Verified purple pill (rgba(123,91,245,.2)); hero slab under a brand-gradient scrim with the film-reel glyph as watermark in place of the unsplash photo (offline culture); sparkle eyebrow "Featured Community Addon"; hero name derives "Torrentio v2.4" from the first two version segments; Install Addon gradient CTA beside View Details glass; card anatomy exactly as drawn - 64px gradient art tile, INSTALLS caps stat top-right, name plus description, hairline footer carrying version caps and the single action; hover lift border #7B5BF5 + translateY(-4px) + purple shadow as printed. Deviations, each deliberate: the sidebar filter rail became chips with live counts (this chrome has no sidebar room; the Series chip honestly shows 0); carousel carets omitted because every card is already on the page; grid uses auto-fill minmax(280px,1fr) so a 390px viewport collapses to one column without any grid media query; Stremio copy renamed Scenix; the "worlds largest" typo ships corrected; stat colour rule derived once (one million or more earns lime #6DBB00 bold, everything else stays dim white); dead-state rows gain a QUIET amber tag the design never drew; the hero hides while searching or filtering and the featured row is then excluded from the grid so no addon sells twice on one screen; rows without an install tally hide the stat block rather than print null.

**Honesty budget.** Install tallies (3.9M, 2.4M, 1.8M...) are fabricated fixture facts, not measurements - the fixtures own them and the directory note says "descriptors only, no live index is claimed". The detail modal repeats that claim per row. Toast vocabulary stays inside the measured neutral/warn/match set (there is no 'good' tone in this shell).

**Verification (webshot against hub :8897).** Desktop plate r224-addons-desktop.png (1886x983); phone plate r224-addons-phone.png (390x844 --touch, five tabbar stops fit). Probe run asserted end to end: chips read ["All addons 8","Movies 1","Series 0","Channels 5","Utility 2","Installed 5"]; default grid shows 7 cards with the hero visible; the Installed chip lists exactly the five listAddons() names with the hero hidden; installing Night Market fires the toast, flips its button to Installed, and recomputes the Installed chip 5->6 with no reload; a card click opens sc-modal and Escape closes it; searching "zzz-nothing" lands on the honest empty block whose Clear button restores 7 cards and empties the field. node --check clean on all four touched JS files; CJK scan zero across the five touched files.
## r225 - My Library fidelity pass vs the af19874e sheet

- Topic: faithful adaptation of the My List design sheet (design-af19874e-8cbd-471e-9c13-5f3986fab223.html, 253 lines, researched line by line) into packages/shell-web/screens/mylist.js. The shell already owns nav and sidebar, so the screen stays main-column only.
- Shipped: live count badge beside the title; sort pill (Recently added default = newest save first, Title A-Z, Year newest) with role=menu / menuitemradio semantics, outside-pointerdown and Escape close; sticky filter bar holding facet chips with live counts (radio semantics: pressing the live chip drops back to All) plus a local search whose Escape clears it; the Not Finished chip appears only when a profile is picked, because progress bars only exist for a profile; poster grid on its own auto-fill rule; trailing Browse Addons CTA tile matched to poster aspect; two upgraded empty states (true empty with bookmark well and Discover Titles pill, narrowed empty with cause-specific copy and a line-variant button action); an honest status line that always states what is shown and why, including the stale-id clause and the no-profile clause.
- SSOT untouched: id storage and the star stay owned by packages/shell-web/mylist.js (readIds, toggleMyList, makeSaveToggle); item facts come from ctx.source.getLibrary(); progress ratios come from the continue rail of the picked profile; house components sc-chip, sc-button, sc-brand, sc-card are reused; two new stroke icons (sortAsc, chevronDown) joined icons.js STROKE_PATHS.
- Documented deviations from the sheet, repeated in the screen header comment: no sidebar column (shell owns it), the sheet's static counts become live counts, docs-kind titles stay reachable through All and search because the chip set mirrors the sheet, and no episode-count or numeric-rating meta rows were invented (the catalog carries a cert string, year and runtime only).
- Bug one, fixed: the sort dropdown photographed itself open forever because the author display:flex rule beat the UA [hidden] rule; shell.css now carries an explicit .sc-mylist__sortmenu[hidden] off switch.
- Bug two, fixed: the saved-id list was snapshotted once per visit, so an unstar mid-visit left the badge, chip counts and grid stale until the next route entry; readIds/rank/known/stale now sit behind refreshSaved(), called at the top of every paint().
- Proof-recipe lesson worth keeping: the first desktop plate read NO GRID because the localStorage seed landed after boot had already rendered the empty state. Plates now put #/mylist in the URL and seed-then-reload, so storage exists before renderMyList reads it; the profile is seeded as scenix.profile=p-aarav (mock-source ids are p-aarav, p-isha, p-ruhi).
- Probe evidence (webshot eval prints): default order t20,t15,t12,t11,t10,t09,t08,t07,t06,t05,t04,t03,t02,t01 (newest save first); menu hidden by default then open with aria-expanded true; facet movie narrows 14 to 5 with the pressed chip labelled; az sort reorders and moves the check mark; search 'a' reports Showing 9 of 14; Escape restores 14; unstar t20 drops the badge to 13 titles and recounts chips live with one toast; CTA href is #/addons; the sticky bar pins from top 210 to top 0 while .sc-main scrolls to its 274 maximum; the empty state shows the well, the My list is empty title and the Discover Titles href #/browse.
- Plates: r225-library-desktop.png at 1886x983 and r225-library-phone.png at 390x844 touch, both shot from the served hub build after the two fixes above.

## r226 - the Settings PIN: one door for the shelf that ships secrets

The Ask: community add-ons carry install scripts and tokens, so the shelf that
lists them deserves a household lock, v1-style. Parity arc turn 226 ports the
whole v1 PIN ritual into shell-web and rules the navigation around it.

### The nav ruling: one front door, deep links still welcome
Add-on discovery loses its three nav seats this turn: the header pill, the
phone tabbar stop, and the footer link all go. The owner call is that add-ons
are a setup act, not a browse act - a household configures the directory once,
not five times an evening. The single front door is Settings > Addons pane,
where a new Community directory row carries the honest copy and an
Open add-ons button that routes to #/addons. The route registration stays:
deep links and bookmarks keep working, they just meet a guarded door when the
PIN is armed. app.js drops the addons entry from the active-stop map so no
screen pretends a missing stop is lit.

### Owner modules: household-lock.js and pinpad.js
household-lock.js owns every digit decision: storage key scenix.settings.lock
holding {pin, enabled}, the validPin rule (/^\d{4,8}$/), corrupt-storage
degradation to no-lock, and the session half kept in memory only - a boot never
inherits last night's unlock, matching the v1 adminUnlocked precedent.
pinpad.js owns the dialog and nothing else: two moods like v1 (verify checks
an entry against the stored answer, set collects one from scratch), an honest
dot field showing the full 4-to-8 room rather than just what was typed, the
shake-on-wrong reflex as a CSS keyframe with a scoped reduced-motion override
(the global kill switch covers transitions, not animations), and
askHouseholdPin marking the session unlocked on success. Cancel, Escape and
backdrop all resolve false so callers branch on one value.

### v1 flows, honored exactly
Re-arm proves: switching the lock on with no stored PIN opens the set-pad, and
switching it on again with a stored PIN verifies first. Disarm is free: the
toggle off never asks. One proof per boot: a verified session walks through
every guarded door until reload. Change PIN verifies the old before collecting
the new; Remove verifies then clears; each edit toasts warn-toned when it took
something away.

### The deviation, stated out loud
Settings elsewhere drafts changes behind Save/Discard. The PIN row commits
immediately instead: the lock is a device fact like theme, not a page draft,
and a half-saved PIN that gates another screen would lie. The split is written
in a settings.js comment next to the row so the next reader meets it as law.

### Gate lives in the screen, not the router
renderAddons guards at its top: locked boots return a lockgate card (tile,
honest note about every guarded door opening until the next boot, and the
Unlock add-ons button). A router-level guard would fork routing truth across
two owners; the screen owning its own door keeps one source of truth. The same
guard answers deep links while locked, which the phone plate proved by walking
home then back to add-ons.

### Motion and card craft
motion.js gains popIn (pad entrance) and staggerRise (card arrival, .05 step,
capped, clearProps so hover lifts survive). Entrance fires once per screen
paint - filters and search repaint silently. sc-card gains the veil: a black
wash revealing a centered play circle, gated to hover-capable pointers, plus
the lifted-art hover at a pure translateY(-8px). No scale: the user complaint
af19874e called scaling mush, so translate alone carries the rise and the
house shadow stack sells it. components.css gains sc-button[hidden]
display:none - the element idiom honors hidden now because author display was
beating the UA attribute.

### Proof plates
r226-pinpad-set.png (set-pad over the Account pane), r226-probe2.png (PIN row
with Remove hidden while empty), r226-pin-wrong.png (four lit dots plus the
wrong-PIN error line), r226-addons-unlocked.png (grid after unlock), the
phone trio r226-phone-gate / r226-phone-pinpad / r226-phone-addons, and
r226-hover-lift.png. Hover numerics read straight from the DOM under the
pointer: veil opacity 1 with art matrix(1,0,0,1,0,-8) hovered, 0 and none at
idle. One observation logged, not chased: the purple ring on a hovered keypad
key is the house focus ring following the pointer, which is focus.js doing its
job.

## r227 - post-r226 shared-layer two-tier regression sweep
Method: r226 touched SHARED layers (components.css sc-card veil + hidden-button rule,
shell.css/nav, makeCard markup consumed by home/browse/detail/mylist/search), so this
round re-shot the whole shared surface on both tiers in ONE browser session per tier
(hash-switching routes inside a single webshot run to keep serial discipline). Standing
backlog re-checked first and confirmed CLOSED in this ledger: overlap x3, hover-preview +
Top-10, buffering/first-frame (r204/r216/r218), seek-from-mid (r211), search screen maturity
(240 lines: 240ms debounce owned by ctx.search container, race-token seq, recents key
`scenix.recentSearches`, genre/year chips, skeleton, honest empty).

Plates kept (9): r227-browse-desk, r227-detail-desk, r227-search-desk, r227-player-desk,
r227-foot-desk, r227-browse-phone, r227-detail-phone, r227-player-phone,
r227-settings-phone.

Verdicts - both tiers deliberate:
- Browse: chip wrap clean on phone (2-col grid), Show-12-more present, desktop hover
  flyout live on Ironwood Pass.
- Search: honest status line ("Hub search refused or silent - these results are mock"),
  RECENT token, filter chips, grid. Observation: two rings coexisted on the grid - the
  hover ring + veil + play circle under the pointer, and a thin violet outline on another
  card. Read as house focus behaviour (focus.js gliding `.sc-focus-ring` parked on the
  non-pointer card after scripted navigation), benign; recorded, not fixed.
- Foot-desk: settings scrolled to floor confirms the r226 ruling holds - footer links
  Home/Browse/My list/Settings with NO Addons stop, plus the household line
  "(c) 2026 Scenix. One household, one shelf."
- Player stalls on BOTH tiers at 00:44 with the heal toast: NOT a regression. Owner named:
  packages/core/mock-source.js L468-469 scripts the healing beat (`clock(44)` status +
  "Self-heal: one silent heal per copy per film..." note) for the mock session path.
  Related fact pinned while proving this: a bare `t01` id carries no colon, so renderPlayer
  (player.js L1769) takes the MOCK branch - no `<video>` node exists on that route by
  design (bed-art stage + scripted beats); the hub player with a real video element only
  mounts for colon-prefixed ids. Two probe runs that reported NOVIDEO were correct probes.
- Settings phone: pane strip clips at the right edge ("Accour"); owner check says the strip
  is `overflow-x: auto` (shell.css L3396), so the clip is a scroller edge, swipe-reachable.
  Left as-is; polish candidate only.

Fix shipped (one CSS rule, root-level): `.sc-drail { display: none; }` inside the existing
max-700 block (shell.css). Why: the desktop detail rail lay down as a second top strip on
phones while every other screen shows only the bottom tab bar - two nav layers on one
screen, gear included though the tab bar owns Settings. Hiding the rail makes phone chrome
ONE layer everywhere (tab bar is the single phone primary nav; Browse stays reachable from
home exactly as from every other screen). Desktop unchanged: the rail still owns detail
navigation above 700px, and `body:has(.sc-detail) .sc-nav { display: none; }` (L556) keeps
the global nav out of detail on both tiers, so detail phone now reads hero-first under the
tab bar alone. Re-shot plate r227-detail-phone.png proves it.

Tooling note: one phone sweep webshot hung for 10 minutes BEFORE browser launch (zero
chrome processes, zero stdout, zero plates); killed and the identical command retried
clean in one pass. Environmental flake, no code cause found; retry-on-hang is the remedy.

## r228 - real-hub parity proof, write-gate fix, and the GitHub hygiene rule applied

Owner mandate this round (stated repeatedly): nothing conversational, private, or pictorial goes to
GitHub. No screenshots in commits, no chat context in repo docs. Everything below honors that rule.

### Hygiene enforcement (verified)
- Discovery: Scenix-v2 is a LINKED WORKTREE of D:\projects\Scenix (.git/worktrees/Scenix-v2, branch
  v2, same origin). Per-worktree info/exclude is never read by git; rules must live in the COMMON dir
  D:/projects/Scenix/.git/info/exclude. check-ignore -v proves every pattern active there.
- Exclude patterns now: /webshot.png, /*.png, /.ui-shots/, /tmp-*, /r[0-9]*, /scripts/r[0-9]*,
  /scripts/tmp-*, /scripts/proof-media/tone-slow.wav, /docs/V2-MISSION.md. Pattern /r[0-9]* keeps
  README.md safe because Windows FS is case-insensitive (digits after r required).
- Chore commit 3e7261a (v2): untracked 32 root proof pngs, the whole .ui-shots/ tree, webshot.png via
  git rm --cached; disk copies kept. git status in v2 is clean afterwards.
- docs/V2-MISSION.md stays untracked local-only (mission, wire map, settings gap, pivot arc, topology).
- docs/parity-dxbi.md (this ledger) STAYS tracked by decision: engineering work-log, not conversation.
  Owner may veto; untracking is the same two-command shape as the plates.
- History rewrite deliberately skipped: old pushed pngs remain in history; going forward clean.

### Hub write-gate root cause and fix (v1 repo, hub/index.js)
- Symptom: every write (POST /app/v1/play and friends) from the split topology (shell :8899, hub
  :8790) answered 403 cross-origin write refused; reads were fine because CORS is star.
- Gate owner: the cross-origin write block near index.js:6530. Non-GET/HEAD/OPTIONS with an Origin
  header must equal the hub's own origin. Curl proof before fix: POST with Origin 8899 -> 403;
  without Origin the gate passed (400 identity required = wrong curl body, gate fine).
- First attempt SCENIX_WRITE_ORIGINS env allowlist (committed 03c4528 on v1 launch-readiness) worked
  in theory but died in practice: THIS HARNESS CHAIN DROPS ENV VALUES CONTAINING "://" BEFORE THE
  NODE CHILD SEE THEM (measured: plain values and numbers survive, URLs arrive undefined). That is an
  environment fact, recorded here so nobody re-litigates it.
- Root-level fix instead of plumbing: isLoopbackOrigin() beside originEquals(); the gate now passes
  own origin OR any loopback host any port OR SCENIX_WRITE_ORIGINS entry. Rationale written in code:
  a loopback page carries no weaker identity than the Origin-less clients already admitted, so
  refusing 127.0.0.1:8899 while admitting curl protects nothing. Env knob stays as the escape hatch
  for non-loopback foreign origins. Verified: POST with Origin 8899 now reaches the handler
  (400/404 business answers, never gate 403).
- Dev launcher hub/dev-8790.ps1 added so restarts reproduce PORT plus env exactly; job output shows
  full boot banner (addons mounted, caches restored, gateway builtin up).

### Proof plates against the REAL hub (static shell :8899 + ?hub=:8790)
- Home: r228-real-home-desk.png GOOD - real metahub posters, hero "Dig" NOW STREAMING, continue row.
- Detail: r228-diag-desk.png GOOD - real meta render (Heart of the Beast, 99%, synopsis, Play Movie).
  A later frame of the same route showed the mock empty card: when the upstream addons flap (cinemeta
  timeouts, torrentio 429 bursts logged all evening) the probe/rows/meta calls land in the dead window
  and the shell falls back honestly. Contract working as designed, not a rendering bug.
- Player: r228-real-player-desk.png - honest refusal card "The hub answered 404 for imdb:tt7526136 -
  no copy to seat". Curl of the exact v2 body confirms why: {"error":"no playable source",
  "code":"upstream-unavailable"} naming cinemeta(35)/torrent-catalogs(6)/demo-arcade(4)/torrentio(4)
  with nextAction advice. Today the strem.io family refuses us (429) or times out; the player names
  the door instead of faking a stream. Playing-path proof remains the mock/lag hub plates.
- Demo-arcade addon host (:8791) is not running on this box, so one named source is dark by choice.

### Gaps queued for r229 (real-hub testing paid for these)
- Hub /meta should serve its item-cache copy when every upstream addon is down (rows already do via
  BUDGET cached/partial lines; meta does not), so repeat detail opens survive an upstream death.
- When the hub is reachable but one call fails mid-session, screens should print the named fallback
  lines (DETAIL_FALLBACK_LINE family) rather than dropping to pure-mock wording; probe cache 30s makes
  flap windows look like source switches.
- Standalone-mode design (client speaks community-addon protocol direct, hub optional accelerator)
  and the settings-parity port stay planned behind these fixes.

### Verification commands used this round
- git check-ignore -v webshot.png docs/V2-MISSION.md r228-real-home-desk.png tmp-r228-real3.step
  .ui-shots/probe.png (all five matched common-dir exclude).
- curl POST /app/v1/play with file body (--data-binary @file; inline -d quoting lies in pwsh) and
  Origin 8899: gate passed, business answer arrived.
- node scripts/webshot.mjs "<url>" --stepfile f --out out.png --w 1886 --h 983; beware CLI --out
  re-captures AFTER stepfile shot: lines and overwrites them - point --out at scratch when the
  stepfile saves its own plates.
## r229 - the fake-error hunt ended at a third machine

Plan said "add meta-cache fallback". Reads killed that first: hub/index.js makeCtx resolve()
already seeds parts=[cachedItem(identity)], META SETTLE waits pendingFor up to 9s and re-asks
once, and a live GET /app/v1/meta/imdb:tt7526136 returned 200 with real tiles. The fallback was
built-in all along. What was actually broken was the test topology, and measuring it found three
different hubs wearing the same port number.

Measured facts, no assumptions left standing:

- This machine used to answer 8788 from the Scenix-p81 worktree (branch codex/release-p81,
  653KB hub/index.js vs main's 483KB, diverged at b36e800). Its addon world has eight providers
  and zero torrent-capable ones, so every play probe there answered no-copy with tried:[].
- The 8790 clone (main tree, 12 providers incl torrentio) hit real strem.io 429 windows during
  the probe span and answered honest upstream-unavailable. Both answers were true for their rig.
- The household's real hub is NOT this machine: 192.168.0.24:8788 is a separate Linux box
  (ARP MAC 8c-ec-4b-ba-af-a9, TTL 64) running the v1 hub and v1 UI with 24 addons - torrentio,
  hdhub, desiflix, indiastreams, muft, raghav-sources, tpb-4k-porn and friends. POST play for
  imdb:tt7526136 there returns a real copy: Heart.of.the.Beast.2026.1080p.AMZN.WEB-DL.Hindi
  via pixeldrain, probe 206 at 8388 kbps. So "v1 me sab add-ons kaam kar rahe hain" was accurate
  about THAT box, and every v2 refusal I reported earlier was a rig artifact, not a shell bug.
- The v1 UI is served by .24 itself, so its browser fetches are same-origin and its strict
  write gate never fires there. Any other origin - including this machine's v2 shell - gets 403
  cross-origin write refused because that box still runs pre-fix gate code (ssh publickey denied,
  so no remote patch tonight).

Changes landed this round:

- Ported the proven loopback + SCENIX_WRITE_ORIGINS write-gate fix from launch-readiness into
  D:\projects\Scenix-p81\hub\index.js (isLoopbackOrigin, originEquals, WRITE_ORIGINS const,
  gate uses all three). Local 8788 relaunched from p81 with the env set; verified 127.0.0.1
  origins pass, strangers refuse with the allowed list echoed.
- Found scripts/serve.mjs already owns the split-deployment relay: /app/* and /healthz forward
  to HUB_ORIGIN and delete the Origin header on the way out, which is exactly what a strict
  same-origin gate needs. Relaunched 8899 with HUB_ORIGIN=http://192.168.0.24:8788. Verified
  through the relay: /healthz reports 24 addons and POST /app/v1/play with an explicit
  http://127.0.0.1:8899 Origin returns the real HDHub copy instead of 403.
- Plates against the real hub: r229-realm-home-desk/detail/player and the phone trio
  r229-realm-*-phone.png, shot through the 8899 relay.

Two more things the real-hub plates earned their keep on:

- The first detail render against .24 died with "name.split is not a function": that box's cinemeta
  ships cast as {name, character, profile} objects while every rig tested until tonight sent bare
  strings or nothing, so the screen crashed on third-party data shape exactly where the ecosystem
  promise begins. Fix at the wire boundary instead of the symptom: hub-source toItem now runs cast
  through personList(), which accepts string entries, object entries with a name, and drops the rest,
  so no screen can crash on one addon's opinion again. detail.js then earns the upgrade - entries
  with a profile URL show the real TMDB face over an initials disc that survives load errors, and
  the character name renders under the actor when the addon named one.
- webshot.mjs learned two harness truths tonight. Step-file verbs carry a human space after the
  colon, and an untrimmed arg wrote six plates behind a leading space in the filename, which also
  made absolute paths resolve under cwd because a leading space defeats drive-letter parsing. And a
  dead browser used to hang a run forever in silence; send() now bounds every CDP call at 45s and
  reports the timeout in the log instead (it caught a stalled screenshot mid-run and the run still
  finished its remaining shots).

- The same plates exposed a second dropped field: .24 meta carries a real provider list under
  sources (torrentio-style rows with label, quality, seeders), and the shell had been emptying the
  streams panel in hub mode because every rig tested until tonight answered meta without one. The
  wire boundary owns that shape now too - toItem maps sources through sourceList(), normalizing each
  row onto label/quality/band/provider/note - and detail.js renders hub rows through the same
  renderer as mock rows, counting them in the panel head and letting the hero band chip light from
  the normalized token. When a hub truly sends no providers the honest note still stands alone.
- Plate timing taught one harness truth more: cold metahub.space batches take longer than the old
  three-second settle, so early phone plates painted stage-light gradients over art that was still
  in flight (a DOM probe showed the same images loaded fine fifteen seconds later). The step files
  now wait nine seconds after the gate before the home shot; product behaviour was never wrong,
  only the camera.

Open threads left honest: .24 runs old gate code until its checkout is updated (the relay hides
it here, but a direct LAN client on another origin would still be refused); local 8788 (p81) and
8790 (main tree) stay up as spare rigs; the p81 gate port sits unpushed on codex/release-p81;
one .24 genre chip reads "Aventura" beside English tags - third-party data kept honest, not edited.
## r230 - the direct add-on door: community protocol straight from the browser

The mission's hard constraint is that standalone mode - no hub in sight - must stand on
its own feet like Stremio, with the hub as an optional better-experience layer. An add-on
ecosystem that only works through the hub fails that test on day one, so this round opens
the third door for add-on facts. Owner split, written down before code: core/mock-source
createAddonAdmin keeps ownership of the curated community directory (the shelf rows),
hub-source.js keeps the household hub wire (/app/v1/*), and the new
packages/shell-web/addon-direct.js owns the browser-direct protocol - URLs a person
pastes themselves, fetched from this device with no hub anywhere in the path. Three doors,
one keeper each; nobody grows a fourth parallel branch.

addon-direct.js is pure wire: normalizeAddonUrl accepts either Stremio convention (bare
base or full manifest path, trailing slashes stripped), baseUrlOf reduces any spelling to
one stable identity for de-duplication, readDirect/saveDirect persist the list under
scenix.addons.direct and swallow private-mode storage failures, and probeManifest fetches
with an 8-second abort and never throws - every outcome returns either a sanitized manifest
or a human-phrased refusal reason (HTTP status, non-JSON answer, missing id/name, timeout,
network message). The Add-ons screen gained a Direct add-ons band under the filter tools:
one input, one sc-button, Enter also commits, persisted rows re-probe silently on every
visit, and each row wears an honest status chip - probing..., connected (manifest name,
version, types and resources), or refused: <reason> - plus a Remove control.

Evidence gathered before writing anything: torrentio.strem.fun/manifest.json answered 200
in 0.32s with access-control-allow-origin: *, which is what makes a browser-direct fetch
legal at all; opensubtitles-v3 answered 429 and the deno cinemeta mirror is dead, so both
stay out of the proof set; and the household hub at 192.168.0.24:8788 serves
/app/v1/community-addon-directory with 128 real entries (id, name, version, trust,
resources), parked as the future seeding source for suggested doors once a hub answers.

Plates close it on both tiers. Desktop: the Torrentio row resolved its real name and
"v0.0.15 - movie, series, anime, other - stream" meta with a green connected chip while
https://nope.invalid/ wore a red refused: Failed to fetch chip beside a working Remove -
the refusal told the truth instead of hiding. Phone at 390x844: the band wraps to a full-width
input over its own button row, chips stack under names, tab bar clean, zero overflow. Two
harness truths came out of the run and belong in the log: the :8899 relay serves the shell
at /packages/shell-web/index.html and answers 404 at the root (the first plate pair was a
black page), and --touch alone keeps window metrics - --w/--h are the real phone switch
(the second plate pair shot at 1920x1080 before the fix).

Open threads carried forward: the direct door proves manifests today; consuming their
catalogs, streams and subtitles from home/detail/player when the hub is off is the next
slice of the same door. Seeding suggested doors from community-addon-directory waits on the
hub-reachable tier. Then r231 turns to settings parity.
## r231 - the Add-ons shelf meets the live community index

Owner split written down before code: the hub owns the index truth (one GET
/app/v1/community-addon-directory, 128 entries on the household box at
192.168.0.24:8788), the screen owns presentation, and hub-source.js owns the
wire: `directory()`, `installCommunityAddon(id)` (POST with the acknowledgement
body the protocol demands), `removeAddon(id)` (DELETE /app/v1/addons/{id}).
Nothing else fetches the directory, so no second cache can disagree with the
first. Live rows replace the mock shelf entirely once the hub answers: mock
entries survive only where they are installed, merged behind the same cards,
and every chip count becomes server truth (All 130 = 128 live + 2 locally
installed mocks; Movies 113, Series 14, Channels 2, Utility 1, Installed 5).
Each live row carries a deterministic kind tile - movie/series/channel/utility
map to brand/violet/cyan/slate art with film/tv/tower/puzzle glyphs - so a
descriptor with no artwork still lands on a deliberate card. The header badge
swaps its claim with the mode: Official & Verified while the shelf describes
itself, Community index while the hub answers, because an unreviewed index
cannot ship a verified badge without lying. The featured hero hides in live
mode - the directory publishes no featured flag - and that deviation is a
documented hole until the hub grows one, not a silent omission.

Install and remove run on the hub itself, guarded by a mutating set so a
double click cannot double-fire, with every refusal branch speaking plainly:
configuration-required hands the flow to the Sources parity round that will own
setup sessions, 403 names the household PIN, 404 calls the listing stale and
resyncs, anything else reports the status code verbatim. A success captures the
addon id from the install response - the directory rows carry no provenance, so
that response is the only place the communityId-to-addonId map exists - and a
silent resync then lets server truth replace this visit's local flips. One live
fetch per visit starts after the mock shelf is painted so the fast first frame
always wins; a miss retries on the hub's re-probe rhythm, bounded at three
attempts, because one flaky probe must not freeze the shelf in fiction for a
whole visit. Measured: a run whose probe blinked produced a byte-identical
mock plate (same sha256 as the offline capture) and that duplicate became the
proof the retry gap was real.

The household hub then corrected an assumption this log had been carrying. An
earlier round recorded that 192.168.0.24 keeps no lock key in /app/v1/settings
and therefore admits admin mutations without a session. Wrong for mutations:
POST .../community-addon-directory/{id}/install answers 403
{"error":"the household settings PIN is needed","gate":"settings-lock",
"sessionRequired":true} both through the relay and straight from node, while
the GET directory stays open to anyone. The relay is innocent by construction -
it forwards every request header but Origin and pipes bodies - which isolates
the gate to the hub itself. So browsing is live today and installing waits on
the hub-PIN unlock pane that belongs to the Settings parity round; the 403 toast
says exactly that instead of pointing at a door that does not exist yet.
household-lock.js stays what it is: the local UI lock over the Add-ons route,
a different owner from the hub's session gate.

Two latent defects closed on the way. Author-level display rules beat the UA
[hidden] rule, and three Add-ons elements - the grid, the empty state, the hero
- set display in shell.css while paint() toggles them through the attribute, so
every filtered view since r226 kept painting the hero slab over an empty result
set; explicit [hidden] guards now sit beside each rule, the house pattern the
mylist sortmenu comment already spelled out. And the webshot harness raced its
own fixed debugging port across back-to-back runs ("no debuggable page
appeared"); per-run --port removes the race, and a phone plate without --touch
or with under six seconds of wait photographs the boot splash instead of the
shelf.

Plates close it on three tiers. Desktop 1920x1080: the live note names the
household hub and 128 entries, chips carry server counts, cards show real
community names (Clockrr, addic7ed subtitles by dexter21767, AfterCredits, AIO
Subtitle PRO) with their versions, and no hero interrupts. Phone 390x844 with
touch metrics: the note wraps, chips stack two rows, the direct band folds
full-width, one card column over the tab bar. Offline against a dead hub origin:
the mock shelf returns whole - Mock Source Addon, Old Satellite Mirror, the
Torrentio hero and the quiet chip - because a refused index must cost nothing
but the claim. Forensic eval runs pinned the gate story: directory flags read
installed:false before and after an attempted install while the addon list holds
31 rows, and the direct POST proves the 403 is the hub's, not the relay's.

Open threads carried forward: the hub-PIN unlock pane inside Settings parity;
whether the directory flips its installed flag once an install actually succeeds
(untested - the gate blocked the first success); provenance columns for
community ids on addon rows; consuming direct-door catalogs, streams and
subtitles into home/detail/player when the hub is off; then the SDK and theme
surface that makes this ecosystem shippable to outside developers.

## r232 - the hub household session unlock lands where the handoff said it would
- hub-port owns the admin session lifecycle now: x-scenix-admin-session header, unlock(pin),
  adminSnapshot(), clearAdminSession(); request and requestFull wrap through it so every protected
  write carries the session automatically once unlocked. The shell-local household-lock stays a
  separate UI lock; the two are never confused in copy again.
- pinpad learns async verify: opts.check may return a promise; the OK key holds a checking label
  while the verdict travels, then the answer lands inside the pad - a wrong PIN shakes there, a
  right one settles. Sync checks keep working untouched.
- Settings About gains the Hub session section: one honest row per state (hub unreachable, no PIN
  set on the hub, session already open, locked) with the Unlock door only when there is something
  to unlock. The row subscribes to sc-hub-status, so a cold-hub probe flip six seconds after boot
  corrects the row instead of leaving a stale lie on screen.
- Addons 403 toast copy now names the real door: Settings then About then Hub session, instead of
  promising an unlock pane that only existed in the plan.
- sc-button joins the root-fix league: label enters observedAttributes. A live label swap used to
  stick on screen forever unless some other observed attribute happened to trigger a sync mid-way;
  the pinpad round trip (Unlock -> Checking... -> Unlock) proved the gap, and the component now
  repaints on its own contract.
- Evidence: plates r232-settings-locked, r232-pinpad, r232-settings-wrongpin,
  r232-settings-offline, r232-settings-phone. Eval JSON states: live locked copy with Unlock
  visible; wrong PIN keeps the pad open with the hub's own message and the OK key restored;
  ?hub=off shows the unreachable copy with the button hidden; phone 390x844 paints one column with
  an 83px tap target.
- Harness note kept honest: webshot takes the URL as argv[0]; a --url flag is not read and the run
  silently stays on the browser new-tab page. Two runs were lost to that silence before the fix.
- Still open: the install-flip full loop needs the real .24 Settings PIN value (user item one).
## r233 - the hub health document finally spends itself on honest rows
- Settings About gains the Hub health section this parity round planned: software identity
  (scenix-hub version, port, scheme, TLS), the addon census with last-fetch error counts and the
  first four offending names, gateway engine kind/mode/reachability/prepared count, the debrid
  note verbatim from the hub, and cache water levels (segment disk MB against cap, item store MB
  against cap, entry count). Every number comes from /healthz; the shell owns no arithmetic here.
- The section degrades honestly like everything else in this build: with no hub on the network one
  row says so and paints no controls; a hub that answers without the document says exactly that.
  A fetched-at timestamp sits above the Refresh health line button so staleness is visible, not
  assumed. paintHealth rides the same sc-hub-status flip channel as the session row, so a late cold
  hub probe repaints both instead of leaving stale copy.
- Evidence: desk plate r233-hubhealth-desk after the comma-splice copy fix ("in mode auto, and it
  is reachable"); eval JSON matched curl ground truth field for field (24 registered, 22 enabled,
  18 errored starting Torrentio/FenixFlix/HdHub/DesiFlix; external engine reachable, 45 prepared;
  debrid note verbatim; 2 of 2048 MB segment, 3754 of 4096 MB store, 60 entries). Phone 390x844
  paints six rows with a 133px Refresh target; ?hub=off paints exactly one row and zero buttons.
- NCI log for this slice: search route answered 403 shared_bearer_user_data_denied (the earlier
  503 nci_timeout has mutated but the lane is still closed); fell back to targeted reads of
  settings.js and a live healthz dump before writing any code.
- Still open: the install-flip full loop needs the real .24 Settings PIN value (user item one).
## r234 - player chrome: three phone-tier geometry bugs, one owner each (shell.css)

Backlog item "bottom-right bar overlap (times vs fullscreen)" reproduced on the
handheld pane only, and chasing it uncovered three separate root causes in the
player chrome, all fixed at their owning rule.

1. `.sc-player__utils` stretched box eating taps. The base section parks the
   corner cluster with `top:50%` plus a translate; the immersive tier
   (`max-width:760px`) cancels the translate but never the top. An absolutely
   positioned box with both top and bottom resolves its height between them, so
   the invisible corner measured 130x387 px on a 390 px pane instead of hugging
   its 32 px button row, and because the corner owns `pointer-events:auto` the
   stretched band intercepted every tap aimed at the duration clock and the
   right end of the scrub. Measured before: duration-clock rect intersected the
   utils rect by 30x12 px and `elementFromPoint` at the clock centre returned
   the utils div. Fix: `top:auto` inside the immersive rule. After: utils hugs
   `[237,784,367,815]`, four intersection pairs (pos/utils, dur/utils, state/
   utils, state/dur, state/pos) all null, clock hit-tests to itself.

2. `.sc-player__tally` printed one word per line. The stall tally was an
   `inline-flex` with a gap, making the note and its strong word two flex
   columns; the state chip caps its width, so both columns shrank to
   min-content and the sentence broke into single words. Fix: the tally flows
   as text - `display:inline`, spacing carried by a margin on the strong word
   instead of a flex gap. Text wraps where the chip ends on any pane.

3. `.sc-player__state` could never grow past half the frame. Centring through
   `left:50%` plus `translateX(-50%)` leaves an absolutely positioned box with
   a single horizontal offset, so shrink-to-fit computes against
   (containing block minus left) - half the viewport on the handheld pane. The
   declared `max-width:min(modal-w,86vw)` was therefore unreachable and the
   stall chip sat at ~82 px wide with the sentence crushed inside it. Fix at
   the base rule, which owns centring for both tiers: `left:0; right:0;
   margin-inline:auto; width:fit-content`, translate hack removed. Same visual
   hug, real room to grow. Phone chip grew from 82 px to 336 px wide and the
   sentence now reads as two honest lines; desk keeps its top-caption placement
   unchanged (`[661,87,1225,154]`).

Evidence: webshot rects and hit-tests at 390x844 touch and 1886x983 before and
after each fix; wake-state plates `r234-player-phone-wake.png` and
`r234-player-desk-wake.png` show the awake chrome, the flowing tally sentence
and zero overlapping bands on both tiers. Desk utils stayed static full-width
(`[36,894,1850,931]`), proving the desktop tier never paid for any of this.

Noted for later, not fixed here: the desk seat line prints
"mock,English" without the space after the comma - factline copy assembly, own
slice when touched.
## r235 - standalone detail crash: mock cast never matched the wire contract

A route sweep of the handheld pane (gate, home after profile pick, addons,
search, my list, detail) using a horizontal-overflow probe per route found one
real defect and closed four suspicions.

The defect: opening any title detail while no hub answers threw
`Cannot read properties of undefined (reading 'split')` inside renderDetail
and fell back to the generic error screen. The detail screen consumes one cast
shape, `{name, character, profile}`, because hub-source.personList publishes
exactly that for live addon payloads; hub-mode renders therefore worked. The
mock source, which is also a wire boundary and the only answer in standalone
mode, published bare strings from its cast pool, so `entry.name.split` met a
string. Every standalone detail open - deep link or card tap - hit the error
screen. Fix at the owning boundary: castFor now maps each pool pick onto the
contract shape with an empty character and null profile, mirroring what
personList guarantees for live payloads. Verified on three plates: hub mode
phone, standalone phone and desktop all render four cast entries with
initial discs and names, zero page errors (r235-detail-phone.png,
r235-detail-phone-off.png, r235-detail-desk.png).

Suspicions closed without a change, with evidence:

- The profile gate ("Who's watching?") is the true owner of the bare hash;
  earlier "home" probes had silently captured other frames because webshot
  re-saves its `--out` file at exit and overwrites mid-run step shots. Route
  probes now read the DOM identity of the rendered screen instead of trusting
  the frame.
- Home rails flag horizontal overflow by design: `.sc-rail__track` measures
  `overflow-x:auto` with scrollWidth above clientWidth, and the document
  scroller stays at viewport width. The addons hero watermark bleeding past
  the right edge is likewise authored (`right:-24px`, opacity 0.16) and clipped
  by the card.
- The seat line suspected of printing "mock,English" was read character by
  character from the live DOM: comma then space are present; the joined look
  was a preview-downscale artifact.
- Search and my list pass the overflow probe clean; my list shows its honest
  empty state with the Discover Titles door.

Standalone messaging stayed honest through the sweep: the profile-load toast
names the shelf ("Showing only Aarav's shelf") and the my list copy states
that saved titles live in this browser under one key.
## r236 - the stall cue: a slow nav now shows work in flight

The remaining-route sweep finished the matrix: every route from the bare hash
to party renders its own screen on phone and desktop with zero horizontal
overflow (browse, categories, channels, games, gallery, party, manage, sources
probed clean on both tiers; search, my list and detail carried over from
r235). One artifact of that sweep turned into this round's fix: navigating to a
slow route left the previous screen on display with no signal at all while the
URL had already moved on - under a throttled network the party lobbies arrived
seconds later and the window between tap and swap read as a dead control.

Route rendering owns exactly one await per navigation, so it owns the cue.
app.js now flags the well busy past a 180ms grace period whenever a render is
still in flight and clears the flag on success and failure alike; shell.css
draws a two-pixel indeterminate brand bar sticky to the top of the single
scroller, lifted above the fixed nav because that nav's top stop is solid page
background and would paint the bar out exactly where the eye looks for
progress. Reduced motion swaps the sweep for an honest static rule. Fast local
renders never reach the grace period, so ordinary taps stay flash-free.

Proof: with the network lied about at 20kbps/600ms, a tap on party captured at
400ms shows the bar sweeping over the still-mounted home screen on phone and
desktop (r236-stall-phone.png, r236-stall-desk.png), with aria-busy true and
the busy class asserted in the same eval as each capture; releasing the
throttle lands the lobby rows and clears both signals. A second suspicion from
the sweep closed as timing, not defect: a desktop probe once read the gallery
screen under the party URL because the party render had not finished yet; with
a longer wait the same probe reads sc-party, which is the stale-frame race the
cue now acknowledges in chrome.
## r237 - backlog verifications plus the toast tabbar lift

Three standing backlog items closed with measurements, then one real defect fixed.

Verified clean, no code needed:

- Bottom-right chrome overlap (times vs fullscreen). Rect intersections measured in four states: phone normal, desktop normal, tally forced visible on both tiers, and phone after a fullscreen button press. Clocks ride one row (y749-761 phone, y855-868 desk), the utility cluster the next row (y784+/y894+), gaps of 20px or more, zero intersections anywhere including the centered tally sliver. Native requestFullscreen rejects a synthetic click (untrusted gesture), so the fullscreen state was reasoned from the same rows; the authored geometry never stacks the two clusters.
- Seek from mid on a healthy source. A pointerdown at 60 percent of the scrub walks the clock optimistically to 31:12 at once, and 1.5s later the seated copy reports 31:13 Playing - the optimistic clock and the hub walk agree. Harness lesson recorded: the jump listener owns `.sc-player__scrub`, not its parent `.sc-player__seekrow`; dispatching on the parent silently does nothing because listeners do not run on descendants. An earlier probe against the parent read as a seek defect and was not one.
- Top-10 prominence per the Netflix case study. The ranked rail passes rank through makeCard into the card attribute and ten ranked cards paint the near-h1 haloed numeral (measured 31x76 box on desktop). Shelf signal already lives on the shelf.

Fixed this round:

- Toasts stole taps from the middle tabs on a phone. The sc-toast stack sits fixed at the bottom gutter while the floating tab bar owns the same edge below it (toast z350 over bar z40), so for the whole roughly three second life of a toast the two middle tabs were covered and untappable. Root fix in the shell phone pass beside the existing body:has padding precedent: while the bar shows, the toast stack lifts clear of it by the same 96*s clearance the shelf tail already uses. Desktop has no bar and never moves; the toast component keeps ownership of its own look, the shell owns the chrome-aware offset. Proof: toast rect [118,710-377,775] against bar [0,786-844], intersection false, and the plate shows all four tab labels fully visible under the floating toast.

## r238 - first-run flow proven and the first v2-line tag cut

Onboarding audited end to end on the phone tier from a cold gate, then the release
step that the backlog carried landed.

Verified, no code needed:

- First-run flow. Cold gate offers Add Profile; the add screen paints a live preview
  that tracks every choice before any write: name echo, initials letter, kind badge
  flipping to Kids, face swatch ring moving to the pressed colour, language chips in
  their pressed states. Create writes one profile, toasts, and lands on Manage where
  the new row carries the same tile, badge, chip and an active Kids mode pill beside
  Change PIN. Backing out before Create would write nothing per the module contract;
  the screen touches no network, stated on the page itself. The r237 toast lift shows
  again here: the created toast clears the tabbar instead of covering the two middle
  tabs.
- Plates kept at the root for viewing: the add form mid-choice and the manage shelf
  with the new person on it.

Cut this round:

- The tag cadence had stalled at the p81-era names (v0.2-p81-107, dated 14 December)
  with no notes anywhere, so an outside developer could not pin anything honest. This
  cut opens docs/RELEASES.md as the single owner of shipped cuts, newest first, and
  tags HEAD as v2.0.0-alpha.1, annotated. The notes state what runs standalone, the
  wire shapes an add-on may publish (identity-gated meta, normalized person lists,
  hero-led home rows, health honesty), the theme token rule, and the three known gaps
  at this cut: unknown production settings-lock pin, the blocked native index query
  lane, and synthetic-gesture fullscreen rejection. Alpha is labelled honestly
  because those gaps are real, not because the proven surfaces are shaky.

## r239 - player touch ergonomics: the scaler was eating the tap floor

Measured the whole control surface at both tiers before touching anything. Desktop is
honest: centre play 59px, skip discs 32px, utility doors 29px, all seated on the stage
bottom with clean rows. The phone tier told a different story: every composed control
carries calc(Npx * var(--s)) and --s sits near 0.72 on a pocket screen, so the sheet's
44px doors landed at 32px, the base four-pixel apron added three more, and the drag
band was 14px tall under an 11px knob. A thumb does not miss by three pixels.

Root fixes in the phone pass of shell.css, one owner each:

- The invisible apron owns the touch floor now: a fixed -7px ring on every player icon
  door, out of flow so no silhouette moves and no verified row shifts. Element probes
  at centre plus three edges land on the button for all three transport doors.
- The scrub wrapper gains a fixed 28px grab height where the scaler offered 14; the
  painted 6px bar keeps its silhouette inside the taller band. Pointer probes at a
  quarter, half and three quarters of the band all hit the scrub, and a pointerdown at
  sixty percent still drives the optimistic jump (clock moved to 31:08 with the reseat
  narration intact).
- The slider knob gets a 22px fixed head over the scaler's 11px, webkit and moz both.

Verified after: utils corner 778-809, scrub band 747-775, clocks 729-741, state chip
608-660 - no pairwise intersection remains, and the drag-jump path still paints its
optimistic line. Plate kept at the root shows the readable knob and calm rows.

Lesson recorded for future CSS passes: two rules of equal specificity inside one media
block resolve by source order, so a fix inserted above an existing rule silently loses
to it. Merge into the original rule or place after; the first attempt here measured
unchanged rects until the values were folded into the later rule itself.

## r240 - the hover flyout could not be flown into, and could stick open forever

The dwell-gated preview opened correctly but its dismissal had two root bugs, both
measured rather than guessed. First, placement leaves a ten-pixel dead band between
the card edge and the panel, so a pointer travelling to the panel's own Play button
crosses bare rail first: pointerout fires with the rail under the cursor and an
instant hide killed the flyout mid-travel. Second, the staying-inside test was
undirected - rt.contains(panel) - and the panel mounts under body, so any landing on
body or html read as "still inside the pair" and exits to plain background never
scheduled at all: the panel stuck over dead rails until scroll or escape rescued it.

Fixes in hover-preview.js, one owner each: card and panel exits now wait a 140ms
grace beat (measured travel time across the dead band) that re-entering the pair
cancels, while every hard vector - press outside, escape, scroll, resize, route swap,
activation - still calls hide straight and clears the timer; and the staying test is
now directed containment, card.contains(rt) or panel.contains(rt), so ancestors of
the pair no longer count as inside. The has() helper died with its last caller and
was removed.

Verification ran on the browse grid because a fresh profile gates the root route and
browse cards carry the sc-card tag without the sc-card class. Inter-step probe latency
measured at two to six milliseconds, so the timeline is honest: panel open after the
dwell, still open two milliseconds past a background exit, closed by two hundred,
still open two hundred fifty milliseconds after re-entering the panel during the
grace, and escape closes synchronously. Plate kept at the root shows the full flyout:
art, title, meta, synopsis, match chip and the two action doors.

Harness lessons banked for future rounds: webshot eval steps do not await async
IIFEs, so timing proofs must use cross-step probes with measured latency or in-page
samplers; and selector truth beats memory - the home rails wear classes the browse
grid does not.

## r241
Caption layer audit on both tiers found one root cause with two faces. The pill rule
scaled its font by the fitted-stage var --s with no floor of its own, and --s tracks
the letterboxed stage rather than the viewport, so spoken lines rendered at ten point
nine pixels on desktop and under eleven on phone - below the r215 microtype floor idiom
in spirit even though above it in literal pixels, because captions are content text and
the 10px label floor never claimed them. Measured sinks into the scrub band followed:
the pill bottom edge sat thirty-one pixels inside the band on desktop and nineteen on
phone once the bigger text grew taller.

Fixes stay inside the one owner rule for the pill: the font and padding now carry max()
reading floors like every other scaled type, and the bottom offset gains a measured
thirty-four pixel clearance beat over the scrub band. Both tiers re-measured green -
fourteen pixel type everywhere, pill bottoms eleven pixels above the band on desktop and
twenty-three on phone, no overlap with utils or scrub left.

The resting-state plate settled a scare from the awake-state probe: chrome sleep hides
the transport circle, scrub and footer entirely after the idle beat, so the pill floats
alone over clean art at rest. The only window where the center circle can sit behind
pill text is the few seconds while controls are awake right after an interaction -
accepted as transient, since attention there belongs to the controls, and lifting the
pill only in the awake state would trade a desktop gain for a phone toast-lane collision.

Harness lessons banked: a stored element reference dies when a screen rebuilds that row,
so the close door must be re-queried per step instead of cached across steps; and the
elementFromPoint class returned by a synthetic pointer dispatch is the honest tell for
which layer actually ate the input - sc-modal__scrim exposed a sheet that had silently
stayed open because its toggle button had been re-rendered away.

## r242
Focus system audit under directional input proved the manager itself healthy - ring
glides, spatial search stays inside the open modal layer, enter activates - but the
arrow trail across the browse grid zigzagged between rows because two kinds of
transient overlay affordance competed with content stops: every card owns an inner
overlay play button, and focusing a card by keyboard opens the hover-preview flyout
whose action buttons sit exactly in the gap between rows. Measured pre-fix trail read
card, flyout button, card instead of card, card, and a down press mid-grid could dump
the user into the panel between two rows of titles.

Root fix lands in one place, visibleFocusables in focus.js, the single owner of the
spatial graph: candidates nested inside a card collapse into the card itself, and
anything inside the flyout leaves the arrow pool entirely. Cards are atomic stops for
directional devices while Tab and pointer keep the fine-grained path - verified post
fix with a pure card-to-card trail, enter opening detail for the focused card, and Tab
from a focused card landing on the inner save control. Blast radius covers every
screen with cards or rails; modals, sheets and the player hold no such nesting and are
untouched. Trade-off recorded: a pure remote without Tab loses the direct play door
inside a card, the same call Stremio television makes.

NCI lane attempted again and answered 403 shared_bearer_user_data_denied on the impact
route, a new failure shape behind the known 5074 timeout, so targeted source reads fell
back in as usual. Harness lessons banked: synthetic keydown dispatch on document drives
the focus handler without CDP timing quirks, while native activation needs the real key
step; and a cross-step measure that returns null usually means the measured element
moved underneath the probe, not that the probe threw.

## r243
Throttled-hub audit probed first-frame honesty where the network actually matters:
hub-on navigation under 20 kbps with 500 ms latency. The offline player already told
the truth early - state line carrying the resume hint, art painted, idle chrome asleep.
The slow route exposed one dishonest window: app.js did flag main busy and the stall
wrapper fired, but its only visual was a 2 px strip that travelled from fully off-left
to fully off-right each cycle, painting nothing for roughly three fifths of every
1.1 s loop. A plate captured mid-stall showed no cue at all over stale content, so a
slow tap still read as a dead tap exactly when the wait grew long.

Root fix stays inside the existing owner block in shell.css and splits the cue into
two layers with one rule: a faint full-width track that never leaves the canvas
proves work is in flight at every instant, and a bright core sweeping via
background-position adds movement without ever needing to exist outside the element.
Reduced motion now drops the sweep and holds a solid half-alpha rule instead of a
static strip whose width override had become redundant. Verified by computed style
sampling during a throttled nav - track colour and full width constant, core position
moving between samples - plus plates two phases apart showing the line present and a
post-resolve shot proving it clears once meta lands.

## r244
Two audits closed with pixels instead of assumptions.

Large viewport first. At 1920x1080 the app scale settles at 1 and the browse wall
lays five balanced columns with symmetric gutters; at the 2526px test width the
scale clamps at its 1.2 ceiling so cards grow to 455px tracks while type keeps
proportion. The column ladder tokens turned out not to be dead after all: the home
rails consume them for per-view shelf density, while the browse wrap grid owns its
auto-fill sizing from the card width token. Two surfaces, two owners, each stated
where it lives - no silent third branch.

Then the regression matrix: thirteen routes swept in single browser passes on both
tiers, desktop 1440x900 and phone 390x844 touch, every route shot and reviewed on
labelled contact sheets. All thirteen render deliberate on both form factors. On a
fresh session with no profile picked, search and detail answer with the profile
gate plus a toast that names the missing precondition outright, which is the honest
diagnostic behaviour the shell promises rather than a defect. Nothing broke since
the caption-floor, focus-atomic and stall-cue rounds; no source change was owed.

## r245 - addon developer guide + direct-door manifest fix
- docs/ADDON-DEV.md shipped: author-side contract. Owners named once each: sdk validateManifest/normalizeConfig/createAddonTransport for grammar and config semantics (checkbox unchecked = key absent); addon-direct.js for the browser door (8s probe timeout, CORS requirement only on this door); mock-source createAddonAdmin for directory rows; hub/core/addons.js as the parsing truth (fetchCatalog extra keys search|genre|skip else literal default; toItem field map incl videos episode map; parseStream kind derivation, size/seeder text fallbacks, behaviorHints, service-link marking; subtitles url-mandatory entries). Verb table + honest miss shapes cross-link ADDON-SURFACE-R6.md instead of repeating it; games.json deferred there too. Ranking reality stated: band shares 50/30/20, unknown band cap 2, dozen slots.
- Root-level fix in addon-direct.js normalizeAddonUrl: origin-only bases carry pathname "/" and the old code APPENDED the suffix, producing "//manifest.json"; strict hosts answer 404 while manual fetches 200. Proved live: throwaway addon host on :9601 showed refused HTTP 404 on the door row while an in-page fetch with identical options returned st200. Fix replaces the root path instead of appending. Unit check: bare host and torrentio-style base now yield single-slash manifest URLs; sub-path bases unchanged.
- End-to-end proof: webshot #/addons, Enter-add http://127.0.0.1:9601, chip reads connected, row names Example Catalog v1.0.0 - movie; browser-origin CORS fetch of the manifest returned com.example.minimal, proving the doc CORS claim. Keeper plate r245-direct-door.png.
- Harness lessons banked: any double-quote character inside a --step value corrupts the Windows native argv lane and eval silently returns null - keep JS strings single-quoted and wrap steps in PS double quotes. sc-button host .click() does not fire sc-press (the inner button emits it); dispatch Enter keydown on the input instead. Throwaway server pattern: node http server job + kill by job id.

## r246 - Hub episode chrome: shelves, URL seats, and one flow column
- Wire owners: hub-source.js wireEpisodes() normalizes hub episode rows (num|number|episode -> num/number/season, drops unnameable rows, year guard above 1900); epToken()/epLine() are the label SSOT (token S1:E2, line "S1:E2 - Title"); epUrl(id, ep) = #/player/<id>?ep=<season>-<number>. playIdentity forwards body.season/body.episode; savedKey = id bare, id:season-number when seated (bare open saves under the bare id: documented seam).
- Router: app.js parseHash is query aware; the player route exposes params.ep; player.js parseEpParam consumes it; back navigation walks seats.
- Detail shelf on both tiers behind FEATURES detailEpisodes; the Play button opens the first catalogued episode so the index-zero assumption is visible; bed hue comes from posterSpec.
- Refusal cards are episode aware and name the requested seat; proven in pixels on both a 404 and a 503 window.
- Mock tier: wireEpisodes accepts the {num,title} shape; ?ep= seeds epIndex; the position key stays the bare id (ledger note only); the sheet Episodes group moved to the first row for order parity with the hub; chip labels unify on epLine.
- Root fix 1: the meta().then callback referenced a bare stage instead of r.stage - a ReferenceError that silently killed the whole callback ever since the bed feature landed; fixed, and the catch now console.warns forever with a comment naming this incident.
- Root fix 2: the desktop top-left stack is now ONE flow column (.sc-player__lockup, display:contents everywhere else): titlecard plus statusrail can no longer collide when a long scene name wraps; the title clamps at two lines; the magic top:96px offset is retired.
- Root fix 3: the phone titlecard set only top while the base card anchors by its bottom edge, stretching it into a 617px invisible tap-eating column over 25px of content; bottom:auto added (measured before/after: height 617 to about 25, overlap true to false).
- Evidence: node probe 62/62 tiles with tokens, hrefs from ?ep=1-1 to ?ep=5-16, junk rows dropped, zero CJK; desk shelf six columns hue 214; phone shelf two columns 177px tiles; back loop reseats ep=1-6; hub player run: titleMeta "S1:E2 - Cat's in the Bag...", next-episode pill, sheet opens Episodes-first with 62 chips and a pressed ring; mock shelf door #/player/t01?ep=0-1; mock player seeds and presses the right chip; rect probes prove the flow column on desktop and the contents dissolve on phone.
- Hub findings: POST /app/v1/play with any explicit Origin header answers 403, so the bridge stripping Origin is the only working play door; the play door flaps 200/404/503 on minute scales plus a ~12s cold start, so warm-until-200 chains before webshot are the standing technique; REMUX copies sometimes fail to decode in headless chromium and the honest "this copy will not play" card fronts the stage.
- Seams for next round: the hub play response already carries episode/nextEpisode/bingeGroup as a future next-pill source; shelf season grouping; toItem episodes pass-through for rails; the "Play Movie" label on series; meta cache across routes; webshot --w yields a 518px innerWidth on this host (window min-width quirk) while phone media still applies.

## r247 - meta feed: single-flight plus session-lifetime cache
- Owner: hub-source.js meta() now owns the whole meta-feed decision. A module-level Map keyed by id holds the IN-FLIGHT promise, so concurrent callers (detail shelf plus player on one route, or two screens at once) share one network flight; resolved answers stay for the session lifetime. Empty answers (no identity) and rejected flights are evicted so a hub flap stays retryable; the caller still sees the rejection on its own chain (observer-only catch), so the loud player catch keeps working. Reload is the documented invalidation door for catalog edits.
- Why: every re-entry (back-loop seat walks, detail-to-player round trips) used to pay the full round trip again. This hits the repeat path of the fast-first-frame target and lives in the module that already owns fetching, one source of truth.
- Evidence (node harness, stubbed hub over a copy of the module): concurrent calls -> fetches=1 and both callers get the same object; three sequential calls -> fetches=1; reject-then-succeed -> fetches=2 with the first error surfaced to its caller and the second call returning identity; empty answer twice -> fetches=2; hub off -> fetches=0 and null.
- Evidence (browser, port 9640 against the local hub): visit 1 logged meta MISS at t=8871ms and shelf anchors appeared 3804ms later; after a home hop, visit 2 logged meta HIT at t=20581ms and anchors appeared 1211ms later. The residual 1211ms on a HIT is pure DOM build of the 62 episode tiles plus route render, no network left on that path. Temporary console logs proved HIT versus MISS directly and were removed after the run.
- Environment finding, big: 192.168.0.24 was unreachable the whole round (TCP connect to port 8788 failed, every warm attempt dead), so proof ran against the LOCAL p81 hub on this box through a throwaway bridge on port 8890 serving worktree statics and proxying /app/v1/* plus /healthz. Two traps met on the way: one, hub-port probes /healthz, which is NOT under /app/v1/, so any bridge that proxies only /app/v1/* silently demotes the page to mock tier and the refusal cards look like hub flaps; two, the local p81 hub is an older build WITHOUT POST /app/v1/play (404), so player chrome could not be proven locally this round and the honest 404 refusal card rendered correctly instead.
- Seams noted, not fixed: the synchronous 62-tile DOM build (~1.2s) is the next cost on the cached path, virtualize or paginate if it ever hurts; the hub-port probe is one shot per screen render and misfired once under load (a visit rendered the mock path with no meta call at all before the scheduled reprobe landed), so widening or caching probe presence is a candidate; ports 9633 through 9640 consumed this round.

## r248 - dev-hub offline playback double plus the starve-voice clobber fix
- Context: the r247 overlap-audit item closed STALE with rect evidence at vw 1886/866/766/518 (every pairwise intersection false; phone tier keeps a 3px stacked clearance). No CSS change needed.
- Discovery: the fixture tier carries NO <video> element at all - createPlayerSession drives the chrome from script - so real media events fire only on the hub tier, which this box could never verify because the local p81 hub play door answered 404.
- New tool: scripts/dev-hub.mjs - permanent offline playback test double, one node process, port 8901 (env DEVHUB_PORT / DEVHUB_UPSTREAM / DEVHUB_KBPS). Serves GET /healthz; POST /app/v1/play with a fixed copy pointing at its own /media/clip.mp4; GET /media/clip.mp4 range-aware (206/416/HEAD) with an optional GLOBAL byte pacer (one 50ms tick shares the MEDIA_KBPS budget across every live response, so parallel range requests cannot multiply the promised pipe); everything else under /app/v1/* proxied to upstream (default 127.0.0.1:8788) without an Origin header; statics from the repo root; the sample clip downloads once into %TEMP%\scenix-dev-hub and play answers an honest 503 when offline with no cached copy. Every request logs with elapsed ms.
- Clip facts: the googleapis gtv-videos-bucket ForBiggerBlazes URL answers 403 to a bare node fetch from this box (browsers succeed), so the double uses https://www.w3schools.com/html/mov_bbb.mp4 (788493 bytes; video.duration measured 10.026667s; CLIP_DURATION_MS literal set to 10027). PowerShell trap met: Invoke-WebRequest -Headers with a Range key throws "The 'Range' header must be modified using the appropriate property or method" - range tests run through node fetch instead.
- Hub-tier playback proof (port 9650): profile gate passed; home card pd:archive-ATripToTheMoon20Fps mounted a real <video> armed at rs=4 with dur 10.026667; a mid seek to 60 percent gave seeking at +5ms with waiting on the same tick and seeked at +29ms with canplay plus playing; the wave-16.3 element-seek verify passed so no hub re-open fired; seat line and statusline agreed; buffered underlay full; first frame essentially instant on localhost. Plate r248-hubplay.png.
- Bug found only now, root cause: chromium emits a stray timeupdate roughly 260ms into a starve window with currentTime unmoved; the unguarded timeupdate handler called markPlaying() plus statusText=lineFor(), flipping the Buffering word and line back to Playing over a frozen frame inside a quarter second (the 3s stallTimer still fired, so Stalled arrived but only after being clobbered). Two probes proved it: a MutationObserver trace showing the revert pairs, and a textContent setter trap on .sc-player__statustext whose Error().stack named player.js:1403 as the writer.
- Root fix: player.js now owns a starving flag beside stallTimer. onStarve raises it; the timeupdate handler skips markPlaying() and the line rewrite while it is raised (clocks, captions and the save throttle keep walking); playing, ended and error lower it. Nothing else touches the flag.
- Evidence (port 9655, dev-hub paced at 30kBps against ~78.6kBps consumption): across a 3.2s freeze the rail held chip=Buffering with the Buffering line through six 500ms samples (t 24468-26956), then Stalled with the stalling line at about t 27422 (waiting at 24422 plus 3s); recovery restored the Playing line on canplay plus playing; clocks stayed frozen at 00:01 with ct 1.97 against dur 00:10 the whole window. Plate r248-stalled.png shows the STALLED chip, the honest line, frozen clocks, the buffered underlay and a real BBB frame on stage.
- Accepted observation: the titlecard meta line keeps "Playing the hub copy." during a stall because it is set once on the first frame; the statusrail is the live voice (role=status, aria-live), so the card meta reads as transport ownership rather than instantaneous state. Deliberate, left alone.
- Ports consumed this round: 9650 through 9655. Next free: 9656.

## r249 - starve voice ownership completed: aim verify guard plus the end-park third voice, phone tier proof

Context: r248 guarded the timeupdate writer behind the starving flag but left
two doors open: the aimAt verify restored lineFor() unconditionally 400ms
after any seek, and a seek parked at the clip end inside a starve deadlocked
the engine with no honest voice at all.

Method: phone probe at --w 390 (innerWidth 518, phone media applies) against
the 30kBps dev-hub. A KeyboardEvent dispatched on document.body reaches the
window capture keydown listener, so CDP-free keys drive nudge/toggle inside
async polling evals. Run one waited for the Stalled chip then fired ArrowLeft;
run two fired ArrowRight.

Finding 1: ArrowLeft landed in the seeded head region and recovered inside
250ms - it never entered the starve-at-verify window, so run one proved
nothing about the guard. ArrowRight clamped to the clip end where the gap sat
and the freeze continued; pre-fix the verify would have shouted the playing
line over the frozen frame at +400ms.

Fix 1 (owner stays the starve window): BUFFER_LINE and STALL_LINE names plus
a stalled flag now live beside starving; starveVoice() picks between them and
onStarve, the 3s escalation and the aimAt verify all ask the window instead
of guessing. Proof: END/BUFFER voice held across +250/+600/+1800ms samples
and through the Stalled escalation (ports 9657-9658).

Finding 2: after the end seek the dev-hub request log shows NO further media
range - the network had nothing left to do while the engine sat at
currentTime = duration with readyState 1. Chromium rewinds from the top only
after a genuine ended event, which this park never produces, so play() cannot
escape either: probe v4 cycled pause/play twice and stayed parked for 5.5s+.

Fix 2: END_LINE third voice gated by parkedAtEnd() (currentTime within 0.3s
of duration) so the promise "the hub keeps working" is replaced by naming the
exit; and toggle()'s play branch moves the seat to zero itself via aimAt(0)
when parked at the end with readyState below 2. readyState >= 2 at the end
means frames decoded and ended is coming, so a healthy last-half-second pause
keeps its place. aimAt owns the move so seat line, clock paint and the 400ms
verify narrate the rewind instead of going silent.

Proof chain (port 9660): park held END_LINE across Buffering, escalation and
verify; first Space gave Paused plus END_LINE; second Space produced ct 0.01
readyState 4 Playing with the honest reseat line and the clock walking
0.01 -> 3.01 across eight samples.

Phone deliberateness: rail rect [24,837,471,35] inside a 983px viewport; the
parked plate shows the PAUSED chip with the two-line wrapped END voice, both
clocks at 00:10, the seek thumb at the end, the seat line and the util row on
their own rows with no overlap. Keeper: r249-phone-parked.png.

Ports 9656-9661 consumed; next free 9662.

## r250 - an empty shelf does not draw its frame on any tier
- Probe: standalone `?hub=off` cold path on dev-hub statics (:8901), fresh browser profile each run, ports 9662-9668 consumed: gate -> Add Profile -> Create "Meera" -> Manage -> Home tab -> Who's watching? -> pick tile -> Home.
- Find: a fresh profile (no progress anywhere) got a "Continue watching" head plus its note floating over ~88px of bare space before Trending now. Owner map: mock-source.js L738 answers continue ids from PROFILE_PROGRESS[profileId] (fresh = {} => items []), while hub rows/continue.js L21 already returns [] when history is empty. So both sources agreed there is nothing to show; only the shell rail loop still drew the frame. The reco grid two screens below had stated the law in its own comment ("empty data means no section at all rather than an empty frame") and the rail loop never obeyed it.
- Fix (packages/shell-web/screens/home.js, rail build loop): one guard - a rail whose items are missing or empty is not appended, comment names the reco-grid law as the owner of this rule. Root-level: the renderer stops promising rows it cannot fill; neither source needed a change because both already told the truth.
- Proof: post-fix solo dump walks hero -> source line -> "Trending now" with the Continue head gone; [data-id] card count unchanged at 26 (the empty rail contributed none). Regression: seeded Aarav, who carries three progress keys, still renders #sc-rail-continue with 3 land cards (port 9668 probe, body shows the Continue watching head). node --check passed on home.js.
- Plate: r250-solo-home.png - fixed solo home at 1440px: billboard, honest source line, Trending shelf directly beneath, no dead band.

## r251 - the scale floor belongs to readability, not to the fit ratio
- Phone sweep first: home, browse, detail, mylist, settings each probed at --w 390 (inner 518 triggers the phone CSS) on dev-hub statics, ports 9669-9673, seeded Aarav picked so shelves have content. All five render deliberate: full-bleed billboard over a 2-card continue rail, chip-wrapped genre filters with an honest "Showing 12 of 24" line, 2-column episode grid, mylist zero-state that says saved titles live in this browser and never asks the hub, settings tab stack. No accident on the phone tier itself.
- The accident lived between tiers: the detail sheet at a windowed desktop (probed --w 900, inner 866) drew episode tiles 93x52 with 5.5px chips. Owner map: app.js computeScale L78-84 is the one place turning viewport into --s; its desktop branch fits against 1920x1080 and clamped 0.5..1.2, so an 866px window got --s 0.5 and every calc(Xpx * var(--s)) halved - epgrid minmax(180px * --s) became 90px columns, the 11px episode token became 5.5px confetti. The phone tier two branches below already carries the readability answer: floor 0.72, chosen because the smallest component type in the sheets is 11px * --s and 0.72 keeps it above 8px.
- Fix (packages/shell-web/app.js computeScale): desktop clamp floor raised 0.5 -> 0.72, the phone tier's own number, with the shared-floor reasoning named in the comment. One owner, one constant, both tiers now agree; no surface needed per-screen patches because --s is the only multiplier in play.
- Proof: post-fix probe at inner 866 reports --s 0.72, epgrid 3 columns of 148px, art 148 wide, token 7.92px - parity with the phone tier's 0.74. Regression probes: inner 1406 still 0.732 (fit above the floor, clamp inert, identical rendering to before), phone inner 518 still 0.74. node --check passed.
- Plates: r251-windowed-detail.png - fixed 866px window: rail nav, readable episode grid on the show's hue bed, cast row, streams panel; r251-phone-detail.png - the same shelf on phone at 2 columns for parity side-by-side.

## r252
- Standing-backlog item "player bar overlap after the scale floor" re-verified post-r251 at windowed inner 866 (--w 900) and phone inner 518 (--w 390). Method fix first: webshot runs send no input, so the auto-hide chrome sleeps; a probe must wake it (key:Space) or elementFromPoint over the bar returns the stage IMG and the plate shows bare art. The earlier "invisible chrome" readings were sleep mode, not stacking or a race.
- Awakened rect dumps: 12 sized controls at 866 (clocks y876-888 at x64-116 and x750-802, transport y793-850, utils row y908-937 spanning x29-837) and 10 at 518 (clocks y866-878, utils y915-947 at x361-494) - zero pairwise intersections above 2px on either tier. The overlap item closes with numbers, not pixels alone.
- Real accident found on the same plates: onState wrote s.note into both .sc-player__card-note and the bottom .sc-player__note, so during WARMING/STALLED one sentence printed twice in a single frame (measured both at opacity 1: card y251, note y956, identical stall copy). Root fix in screens/player.js onState: note() fires only for states without a CARD_KIND moment; the card owns those moments and its silence below is the design, not a dropped write. Post-fix probe: card carries the stall copy while the bottom keeps its distinct playing line; node --check clean.
- Anomaly closures: the fixture tier never creates a video element (mock-source simulates the clock), so vid:null there is by design; and the bare-art plates were chrome sleep, not z-order or mount races. Fixture-tier stalls still narrate honestly under throttle (STALLED card plus the tally runbook).
- Keeper plates: r252-windowed-detail.png (inner 866), r252-phone-detail.png (inner 518). Probe ports consumed through 9693.

## r253
Verification-only round: no code change; three closures with numbers, one plumbing truth recorded so future rounds do not repeat my misreads.
- Windowed-width sweep at 866w (port 9694): #/settings, #/mylist, #/browse, #/addons each answered scrollWidth == clientWidth == 866 with zero right-edge offenders after filtering x-scroll ancestors. The r251 blast-radius remainder is CLOSED. Plates read deliberate: settings sidebar tabs plus cache-slider microcopy; mylist honest empty state; browse three-column grid with "Showing 12 of 24 titles."; addons counts All 8 / Movies 1 / Series 0 / Channels 5 / Utility 2 / Installed 5 behind an honest direct-add door.
- Phone Top-10 rank numerals at 390w (port 9695): ten .sc-card__rank nodes visible, font-size 61.864px, first rect [36,1547,61,1609] fully inside its art box [28,1338,213,1615], z-index 3. Outlined Netflix-style numerals are deliberate, not clipped. Plate r253-top10phone.png.
- Seek-from-mid on a healthy hub source at 900w (ports 9696-9701), closing the long-standing backlog item. New unthrottled dev-hub double on :8902 (DEVHUB_KBPS unset takes the fast path in scripts/dev-hub.mjs L193). Evidence chain: video seated on imdb:tt21357150, buffered full at 10.027s, autoplay held by the browser so the copy runs muted with the honest note; scrub door driven to 50% moved currentTime to exactly 5 with paused preserved and buffered intact; zero stall cards mounted; re-seat voices read "Re-seated at 00:05." and "Seat: 00:05 - moved on the seated copy."; audio line stays honest ("the hub copy carried no audio mix facts"). Plate r253-seekmid.png. Two browser semantics observed and classified NOT bugs: ArrowRight nudge +10 from t=9.8 clamps at end into ended, and play() after ended restarts at 0 per spec; fixture tier (?hub=off) mounts no <video> by design.
- Plumbing truths for future rounds: the hub player gate is a colon identity (player.js renderPlayer: id.includes(":") plus hubOn), so mock ids like t01 always take the fixture path even against a hub server - my first two seek probes were misreads of that, now written down. Dev-hub serves files under ROOT only; "/" answers {"error":"outside repo root"} because sendStatic joins ROOT with an empty rel and fails its own prefix guard (scripts/dev-hub.mjs L135-141) - always load /packages/shell-web/index.html. Hub shelf identities live at rows[].items[].identity (imdb:tt...); streamId arrives empty on those rows.

## r254
Two root-level honesty fixes inside scripts/dev-hub.mjs (the test double every stall proof leans on), each verified with numbers before and after.
- Pacer contract honored: the header comment (L52-56) promises MEDIA_KBPS as an AGGREGATE ceiling across parallel range requests, but pacePump handed every live pacer the full chunk, so N connections delivered N times the wire. Measured on a 30kBps double with two concurrent bounded ranges: 45.9kBps aggregate before, 23.4kBps after; single connection 23.2-23.5kBps; three overlapping browser-shaped ranges (full, tail, mid) summed to 23.6kBps aggregate over 1.58MB. Fix splits each tick budget evenly across live pacers with leftovers going one byte at a time to the first pacers; a pacer that would get zero bytes waits for the next tick. Blast radius: dev-hub only; player/starve-voice code untouched. The canonical throttled port 8901 now runs the fixed code (old-code instance killed).
- Logs name the delivered span: paceFinish printed requested slice bounds even when the client cancelled a speculative range mid-stream, which made a 1.3s cancel of a 788kB probe read as a fast full delivery. It now logs delivered bytes plus complete or cancelled-at. Same browser run under the fixed pacer shows every line inside the ceiling: probe 0-33791 of 0-788492 cancelled-at 1358ms (~25kBps), tail 753664-788492 complete 1412ms (~24.7kBps), main 32768-346111 of 32768-788492 cancelled-at 12526ms (~25.0kBps). This retroactively explains the earlier "initial burst" suspicion: those were cancels, not throughput.
- Browser consequence, verified on the plate r254-stalled-throttled.png: with the honest pipe the hub-tier copy finally stalls in view - chip reads "This copy is stalling - holding the frame while the hub keeps working.", clock parked at 00:02/00:10, scrub shows the buffered head segment, autoplay-mute and seat notes stay honest. Pre-fix bursts used to hide this state on the throttled ports.
- Probe corrections recorded for future rounds: the hub-tier status banner is .sc-player__chip (player.js L1187+); .sc-player__card (L2001+) is the fixture-tier card, so eval queries naming it return none on hub runs. And buffered.end(last) still lies about holes (head ends near 346111 while the tail range sits at 753664+): a reading of ~10s there meant max-contiguous illusion, not a full buffer. Open seam for r255: stall cadence under the honest wire (t=2 after ~14s wall) deserves a voice-cadence pass now that starvation is visible by default.

## r255
Hub-tier starve voice gets a runway gate, owned at the hub event wiring alone (player.js buildHubPlayer). Trigger: an r255 cadence trace sampled every 1.5s over a full copy on the honest 30kBps throttled double (:8901 post-r254) showed the status rail flip-flopping - a lone "Playing" sample at trace+18.4 wedged between Buffering windows, then Buffering again at 19.9 - because every 'playing' event reinstated the Playing voice while the contiguous head buffer held under a second of picture. On a wire this honest that oscillation is the common case, not the edge case.
- Fix: recovery from a starve window now waits for headRunway() >= RESUME_RUNWAY_S (2s of contiguous buffered picture ahead of currentTime) before the voice settles back to Playing; settleRecovery rides the existing timeupdate tick (silent inside a true starve, alive during playback) so no new timer joins the runbook, and the 'playing' handler defers to it. Pause, ended and error still override unconditionally. The Buffering-to-Stalled escalation clock (3s) is untouched.
- Post-fix trace, same probe: the 18.4 blip is gone (Buffering holds through the thin runaways), the t=2.0 freeze escalates to Stalled across three samples as designed, each recovery settles into one sustained Playing run (30.4-31.9, 39.4-43.9), and the clip still ends Finished at the same wall-clock beat (45.4) - no playback-timing regression. Episode shape is now clean per starvation cycle: Buffering -> Stalled -> sustained Playing.
- Probe-owner corrections recorded: hub-tier status surfaces are .sc-player__statusrail with .sc-player__stateword chip and .sc-player__statustext (player.js L629-641); the centered WARMING/STALLED .sc-player__card belongs to the fixture tier only (created after the hub gate returns), and .sc-player__chip is the audio-track chip row. Cadence probes must name the statusrail, not the card.
- Fixture-tier regression gate run on the same server: mock id t01 keeps its centered card node (hidden at 9s, title STALLED present in DOM), no video element, no statusrail - the patch did not leak past the hub tier.

## r256
Chrome deliberateness audit on both tiers plus a hover-preview placement hardening at its single owner.
- Overlap backlog item CLOSED with evidence: on the phone tier (390-wide window, 518x747 viewport after chrome minimums) the statusrail, clocks row and utils row occupy separate bands (rail y601, seekrow y636-682, utils y685+) with zero intersection; on desktop 1280x800 the clocks/scrub row (y~628) and the fullscreen corner (y~668) sit on different rows, so the old "times vs fullscreen" collision cannot occur in either composition.
- The desktop mute/subtitles-left plus fullscreen-right split versus the phone right-cluster is DELIBERATE, not drift: the desktop scope makes .sc-player__utils a full-width space-between flex with explicit left/right groups (shell.css ~L2855-2866), while the phone scope uses display:contents plus absolute placement (shell.css ~L2490-2525). Both compositions are internally consistent; recorded so a later round does not "unify" them by accident.
- Hover preview verified live on the fine-pointer tier: a synthetic pointerover on the first shelf card opened the panel after the 360ms dwell with cloned art, title, meta, synopsis slot and the 99% match chip, all fed from the hovered card only. Plate promoted: r256-hover-flyout.png.
- Fix in hover-preview.js place(): a short viewport can refuse BOTH vertical homes (tall card plus 334px panel), and the old EDGE clamp then parked the panel on top of its own card or clipped its tail off-screen. Measured at a 500-tall window (403 viewport): pre-change geometry put the panel tail 88px below the fold; now the side doors open first - panel landed at card.right+12 with zero overlap area and fully inside the viewport (plate r256-side-fallback.png). The vertical-below and vertical-flip paths are untouched by the change, so healthy viewports behave exactly as before.

## r257
D-pad/spatial-nav ownership ruling plus one chrome exclusion at its single owner.
- Ownership truth found the hard way: packages/design-kit/focus.js ALREADY owns spatial arrow navigation ("ONE focus manager for pointer, keyboard and D-pad" header; FOCUSABLE graph, nearest-centre scoring with cross-row weight 2.2, rail scroll-into-view, gliding .sc-focus-ring). This round first built a parallel branch packages/shell-web/keynav.js, probed it across four directions, then measured focus.js native trails and deleted the parallel module in the same round before any commit. Lesson recorded: the NCI/grep sweep for an existing owner must cover design-kit, not only shell-web; a second document-level keydown listener that re-seeds focus from activeElement silently fights the first one (measured: focusin chain card -> billinfo button -> back to seeded card inside one dispatch, stack attributed to focus.js onKeyDown L197 -> focusAndGlide L148).
- Characterization of native behaviour (fixture tier, 1280x800): from the first shelf card the arrow trail ran Right -> sc-billinfo button, Right -> sc-bill__dot (active carousel dot), Right -> next dot..., Down -> card, Up -> card. Vertical parity and ring-follow were already correct; the blemish was horizontal parking on carousel dots.
- Fix at the single owner (focus.js visibleFocusables filter): .sc-bill__dot leaves the arrow/D-pad graph, extending the r242 ruling that transient/positional chrome stays Tab- and pointer-reachable but never wins a directional step. Dots paginate billboard slides inside one block; measured pre-fix trail parked ring on dot-after-dot so leaving the hero zone cost as many presses as the slide count. Post-fix trail: Right -> sc-billinfo, Right -> Pokemon card, Right -> The Awful Truth, Down -> Family Affairs rail card, Down -> Pirlimpimpim, ring dataset.on=1 throughout. Plate promoted: r257-keynav.png (violet ring crisply around The Awful Truth after ArrowDown from Pokemon, flyout open on the focused card).
- Instrumentation note: window.__knT trace markers plus a capture-phase focusin/focusout logger with Error().stack slices were the fast truth tool this round; every silent return needed its own marker or a seeding branch masqueraded as a swallowed exception. All traces lived in the deleted keynav.js, so no scratch lines reached the committed tree.
- NCI probe attempted this span: answers 403 shared_bearer_user_data_denied (worse than the tracked 503 row 5074); fell back to targeted source reads as usual.

## r258 - rail nav characterized, boundary guard, chrome-entry fix

Probes: fixture tier served by :8901 (live worktree edits), webshot ports
9730-9739, fresh profile per run, Aarav gate each time.

Corrected diagnosis first. The opening reading ("1154px of cards past the
fold unreachable; ejection yanked the track back to scrollLeft 0") was
WRONG, disproved by two trails. Paced walk (one press per 260ms eval):
titles advanced every press while sl followed 190/421/652/883/1154 and room
shrank 964/733/502/271/0. Burst walk (12 synchronous dispatches): the chain
still visited all 10 cards because Chromium fast-forwards repeatedly
cancelled smooth scrollIntoView calls. So at the DOM tail scrollLeft already
pins to max, room is 0, and the old ejection to spatial search was the
CORRECT boundary behaviour; the remembered "sl reset to 0" was spatial
re-entry from OUTSIDE the rail gliding back to card 0 with scrollRail on.

Fix 1 (real glitch, committed): rail chrome entry. At the tail the chain
could step onto the edge chevron. A HIDDEN chevron cannot take focus at all
(focus() on display:none is a no-op - this once masqueraded as a dead branch
until the probe unhid it), but a VISIBLE one has indexOf -1 in the card
list, so cards[-1+1] silently wrapped focus to the FIRST card and a held
Right appeared to loop the shelf (burst trail: ten cards, then sc-rail__
arrow, then back into card 0/1). Chrome inside a rail now enters the card
list at the edge matching its direction. Verified: unhidden prev arrow +
ArrowLeft lands on the last card (idx 9, event defaultPrevented true).

Guard 2 (labelled GUARD, not fix): at a DOM edge with room remaining in the
pressed direction, page the track ~0.8 viewport widths and hold the ring on
the edge card; only at the true scroll boundary does fall-through to spatial
search remain. In the fixture this stays silent because room reaches 0
exactly at the tail; it exists for geometry where the DOM edge precedes the
scroll edge (a last card leaving slack, hub-fed rows of different widths).
No settle timers anywhere: the page scrolls, selection holds, geometry is
read at press time. Owner of both rules: packages/design-kit/focus.js.

Serving integrity proof: HTTP GET of the served focus.js returned byte length
13354 identical to disk, with both r258 markers present, after the second
patch - ruling out stale-server theories that four identical trails raised.

Plate r258-rail-tail.png: Top-10 track scrolled to its tail (cards 6-10 in
view) with the focus ring crisp on the last card "Take Charge of My Heart",
sl=1154=max. NCI not queried this round (board row 5074 still open, 403
shared_bearer_user_data_denied); targeted source reads plus probe trails
used instead.

## r259

Player bottom-bar audit round. Target was the old backlog claim of a bottom-right
overlap between the time clocks and the fullscreen button. Characterization first,
code second: five reachable states were measured before any fix was allowed.

Measure method: named-rect map over pos/dur/seekrow/btns/utilsL/utilsR/fs/skip/pill/
seat/note, pairwise intersection with ancestor-containment excluded (naive
intersection counts parent-child boxes as overlaps and flags everything). Wake fires
PointerEvent + mousemove on the player element itself; a document-level dispatch
never reaches the stage listeners and leaves controls folded at shot time.

Results, all with controls awake (data-idle 0):
- fixture desktop vw 1246: eight named boxes, zero sibling intersections.
- fixture phone vw 518: utils groups dissolve under the pane stack, clocks and fs
  sit in one right column with a clean vertical gap, zero intersections.
- intermediate vw 866: nine named boxes including seat and note, zero intersections.
- hub tier phone vw 518 (unthrottled proxy, PLAYING state): plate shows the stacked
  pane crisp - chip row, clocks, scrubber, seat plus utility trio - nothing touching.
- fullscreen: requestFullscreen is refused by headless Chromium (fullscreenElement
  null after click), so that state stays unreachable for plates; noted honestly.

Ruling: the claimed times-versus-fullscreen overlap does not exist in any reachable
configuration. The layout reflows that risk away (pane stack puts clocks above the
utility row; desktop keeps them on separate rows). Backlog item closed as stale,
no CSS change made against a phantom.

Second closure from the same probes: seek-from-mid honesty on the hub tier. A drag
to 8s of a 10s clip samples pre-seek 8.8, lands optimistic clock 00:08 immediately,
walks at 1x, ends Finished at 00:10. The apparent 8.8-to-8.2 regression was a probe
bug (first snapshot stored the function instead of calling it), not app behaviour.
aimAt verify window and the starve-voice handback at L1807-1822 behave as written.

Tooling lessons banked this round:
- Stepfile assembly: never concatenate here-strings with plus; the join swallows the
  newline and merges wait:500 with the next eval: into one unparseable line, which
  presents as a silently dropped eval. Join block arrays with newline instead. This
  masqueraded for two runs as the known webshot long-eval-null ghost.
- One shot: path reused across tier runs clobbers the previous tier's png before its
  own out copy lands; give each tier its own sink or run once per command.
- scripts/webshot.mjs still carries 49 unstaged insertion lines from earlier rounds
  by design; this round adds none.

NCI not queried: board row 5074 still open (every route 503 nci_timeout), so owner
facts came from targeted source reads of packages/shell-web/screens/player.js and
packages/shell-web/shell.css layout blocks, as in r258.

Plates: r259-controls-desk.png (desktop 1246, awake controls, Buffering voice) and
r259-player-hubphone.png (hub tier phone pane, Playing, clean stack). Both untracked
root pngs per hygiene law.

## r260
- Gap found by probe C + cold plates: a cold-start starve folded ALL chrome after IDLE_MS (idle=1 permanent from t+14.8s while the DOM kept flipping Buffering/Stalled), so a deep stall showed a silent frozen frame. The hub tier carries no .sc-player__card at all (the card is fixture-only), which made the mute worse - the only narration left was the chip and line, and idle-fold hid those too.
- Fix v1: defer gate. Both idle-fold owners (hub builder, fixture builder) now read root.dataset.starve and re-arm instead of folding while a starve window is open. markStarve() is the single writer inside wireHubPlayback for every starving/stalled write site (onStarve entry and its 3s escalation, settleRecovery, ended, error). The fixture tier mirrors its session phase kinds onto the same key in onState; the split of ownership is written down in code comments.
- Fix v2: the defer gate alone could not revive an already-folded stage when a SECOND window opened (first post-fix trace: t+32.9s idle=1 with starve=1). markStarve now edge-wakes through r.wake on the closed-to-open transition; the fixture mirror edge-wakes through its own closure. Closing needs no door - the wake's armed timer folds again 2.6s after the window ends.
- Evidence: :8901 throttled cold run ports 9757/9759 show both windows held awake (idle=0 across every starve sample); :8902 with throttle applied pre-route (port 9761) holds a 16s window, heals at t+29.9 and folds back at t+30.6 (no leak); phone 518x900 (port 9763) holds awake; fixture ?hub=off (port 9764) shows card visible plus idle=0 during stall kinds, fold resuming between phases and the second window un-folding. Plates r260-stall-desk.png and r260-stall-phone.png.
- Characterized edges kept as-is: pausing inside a starve holds the chrome awake (settleRecovery returns early while paused - a pause is engagement, not idleness); the Buffering/Stalled word oscillation under flaky bytes stays (r249 cadence, each flip backed by a fetch event).

## r261 - sub-518px phone geometry blind spot closed; seat/utils overlap root-fixed
Method: webshot --touch turns on mobile device metrics at launch (L197 override), which bypasses the
headless window floor of 518 (--window-size is advisory only; a probe with --w 360 and no --touch
reported innerWidth 518 because nothing overrode it). With --touch --w 360 --h 780: innerWidth 360,
pointer coarse, hover none, plate 360x780. size: step re-overrides mid-run (320x700 audited same way).
Audit canary: every leaf rect against viewport plus pairwise intersect test between the seat box and
every visible player button. Findings at 360x780 and 320x700: home/player/settings sheet show zero
unintended overflow (document scrollWidth equals innerWidth everywhere); the only overflow flags are
rail cards inside horizontal scrollers - by design, scoped to the rail. Real defect found on the player
bottom band: .sc-player__seat (phone tier, absolute left) wrapped its identity line under the absolute
utils cluster; at 360 the mute glyph printed on the tail characters (seat right edge x=223 vs Unmute
left edge x=207), same overlap present at 518 in the r260 phone plate, which was shot WITHOUT --touch
and therefore carried desktop media semantics - noted as a caveat on that plate.
Fix (shell.css phone block, owner of the phone-tier seat): max-width min(62%, calc(100% - 180px)).
The 180px reserve is measured, not guessed: cluster owns the right 153px (Unmute left x=207 at iw=360),
seat left pad costs 23px, 4px slack. Both owners stay absolute; only the reserved span changes.
Verify: pairwise intersect canary reports hits=[] at 360 (seatR=203 < 207) and at 518 (seatR=345);
3x crop-zoom of the fixed band shows three clean wrap lines left of the glyphs.
Left open on purpose: the seat second line still ends on a dangling " - " connector (cosmetic, own
seed); carousel scroller overflow stays as-is; r260 phone plate keeps its desktop-metrics caveat.
Plates: r261-phone-home.png (360x780 touch home), r261-phone-seatfix.png (360x780 player mid-buffer
with the seat clear of the utils cluster).

## r262 - verification closure: hover previews, Top-10 numerals, seek-from-mid, real fullscreen
- Tooling: webshot steps gained mouse/click/key/type kinds; the `js:` arg prefix evaluates to live element coords ([x,y]) so hovers and clicks hit real nodes, no hardcoded pixels. Harness lesson recorded: `mouse:js:` dispatches MOVE only; a press needs `click:js:`. Two early "seek refused" readings were this harness gap, not product.
- Hover stack verified HEALTHY end-to-end (owners: sc-card.js overlay ~L178-202, components.css reveal L132-215 and lift L296-315): computed under hover = overlay opacity 1, veil opacity 1, host transform identity (lift rides inner nodes), rank revealed. Plate shows violet ring + centered veil play + scrim "99% match 19:02 - 11m" + stroked numeral 1, siblings 3/4/5, and the hover-preview.js rich panel (title, duration, synopsis, match, Play/Details) below the hovered card. Seeds CLOSED: "hover previews" and "Top-10 prominence" were already shipped; this round proves them.
- Seek-from-mid CLOSED on both tiers. Healthy tier (:8902): trusted click at 60% of a 10.027s clip fires input+change, element seek lands (ct 7.6, readyState 4, status Playing) and plays through to Finished. Throttled tier (:8901): same click lands ct=6 and holds it, seat reads "Seat: 00:06 - moved on the seated copy.", status goes Buffering then the Stalled voice owns the line (r249 seam intact). Event trace proven: pointerdown -> input(6) -> change(6) -> click, all targeting .sc-player__seek; hit-test chain clean, pointer-events auto.
- Real fullscreen CLOSED: the FS button reaches document.documentElement.requestFullscreen and document.fullscreenElement becomes true; headless surface reflows to screen bounds (800x600) and controls refit cleanly (plate r262-fullscreen.png); Escape exits to false. No fallback note fired.
- Observation logged, no change made: after a mouse click the pointer parks on the bar, so the seek-thumbs panel persists by design (pointerup closes touch pointers only; mouse waits for pointerleave, seek-thumbs.js L227-237); under starve its time box overlaps the stall hint pill. Edge combination, both owners legitimate, left as-is.
- Plates promoted: r262-top10-hover.png, r262-seek-throttled.png, r262-fullscreen.png.

## r263 - dxbi smooth-onboarding borrow: gate autofocus + single-profile boot law
- Clone archaeology closed: upstream repo = https://github.com/notdxbi/dxbi-stremio.git (owner NOT dxbi proper; owner found via Sourcegraph stream API, context:global, patternType:literal, pattern "dxbi.theme.css", then repo filter). Drift facts: single tag v2.38.11; theme.css 4572 lines / 168196 B and plugin.js 17060 lines / 1574236 B - older ledger cites (5352-line theme) are stale, re-derive line numbers from clone C:\Users\dev\AppData\Local\Temp\dxbi-stremio (kept).
- Law sources (clone CHANGELOG): L524 "Who's watching?: Netflix-style picker, shown at start once there's more than one"; L274 "with one viewer the picker never shows at start". Boot-sequence audit of Scenix found NO hole already: theme.apply -> stored-profile re-resolve -> await renderRoute -> splash fade only after first themed route commits (app.js L648-L686); no boot auto-toast (keys hint is player-only). Overlay-competition sweep deemed unnecessary; pivoted to concrete borrows.
- Borrow 1 (focus law): gate() became presentation-only - rows arrive as argument, fetched once per question (home.js renderHome head). Gate auto-focuses the remembered tile else the first non-add tile via requestAnimationFrame(focus({preventScroll:true})) so keyboard/TV remote users land on the answer surface, dx.bi style. Selectors verified against tile construction (.sc-gate__btn, --add variant, dataset.active='1', dataset.profile present on buttons).
- Borrow 2 (single-profile law): a household of one meets the shelf, not a wall holding one tile. OWNER MOVEMENT mid-round: first placed inside renderHome, which broke chrome - syncNav(ctx,nav) runs at the TOP of every renderRoute (app.js L530) and the sole-enter path never navigates, so the links pill/gear/search/chip stayed hidden (pill.hidden=true at build, app.js L181) while home painted: plate showed brand-only bar with navHidden true. Root-level fix: the law joined the app.js boot profile-resolution block ("who do we boot as" = one decision, one owner), landing BEFORE the first renderRoute; localStorage persist + "Profile loaded" toast kept there; zero profiles still gates (Add tile is the way out of an empty house). renderHome reduced to the presentation half with a pointer comment.
- Harness quirks banked: (a) dev-hub static handler 403s "/" by design (containment check dev-hub.mjs L158) - the shell entry URL is /packages/shell-web/index.html; three proofs initially ran against the 403 JSON page. (b) robocopy of the tree into a subdirectory of itself nests a duplicate tmp-r263-src\tmp-r263-src (harmless for serving, deleted with the scratch). (c) stepfile shot steps on the SECONDARY dev-hub (:9787, patched-copy proof server) captured pre-sync fixed-position nav twice while the same run's final --out capture showed it correctly; primary :8902 had shot==sink on every run - treated as a capture race on the secondary instance, not a product bug (DOM computed styles confirmed links visible: white, opacity 1, rect on-screen). (d) webshot eval payloads that are bare arrows serialize to null; wrap in an IIFE.
- Proof matrix: DESK :8902 - FOCUS=p-aarav on gate (ring visible on plate), key:Space activates (native button), home railsKids=8, navHidden=false, gate gone. PHONE :8902 --touch 360x780 - FOCUS=p-aarav, ring visible, four tiles wrap to two clean rows. LAW :9787 patched copy (mock-source trimmed to one profile row) - {"gate":false,"stored":"p-aarav","railsKids":8,"navHidden":false} + plate: shelf direct, no gate, full chrome. Plates promoted to root r263-*.png.
- Infra: second dev-hub job pwsh-78ec6f9c862744a6 (:9787) killed after proof; ports consumed through 9786 otherwise. Temp clone kept for future dxbi borrows.

## r264 - brand-mark unification law + focus-ring geometry repair (user directive round)
- Directive verbatim: "Scenix ka logo & Icon sahi se use karo sab jagah. aur jo hover/bounding box hai uski jagah sahi se hover rakho. bounding border sab jagah bakwas lag raha hai." Three rulings: ONE mark everywhere; the focus ring must sit on the real visual surface; stray square/double bounding boxes die.
- Audit first: fourteen screens already carried `<sc-brand>` in title rows (browse/addons/categories/channels/gallery/games/home/mylist/party/profile/settings/sources groups) - "one mark" was mostly shipped; the stragglers were the nav bar tileMark duplicate, the detail rail play-glyph, the boot splash wordmark-only state, the favicon/default tab icon, and the sheet-05 handheld gradient tile behind the brand holder below 760px (shell.css L2943), which repainted as a boxed logo on every phone chrome surface because home.js L301 gives the gate lockup the `sc-nav__brand` class too.
- Change set (9 files, owners named in comments): design-kit/brand-mark.js exports brandSvgMarkup (single markup source; index.js re-exports); design-kit/focus.js ringRadius now reads computed borderRadius with var(--r-card, 12px) fallback when auto/0px, plus ringAnchor(el) protocol ([data-ring-anchor] child wins) consumed by ringTo for rect AND radius; shell-web/app.js buildNav renders bare `<sc-brand>` (tileMark deleted), brand click routes #/home, emitBrandChrome() paints the favicon from the runtime --brand color (getComputedStyle fallback #7b5bf5) as a data-URI SVG and prepends .sc-boot__mark into #sc-boot at boot; screens/home.js gate tiles get dataset.ringAnchor='1' so the ring hugs the swatch tile with the label outside; screens/detail.js drail takes the bare sc-brand; shell.css owns surface sizes (nav brand 26px*s, chip-avatar soft-shadow hover, .sc-drail__brand holder, .sc-boot__mark sizing, addons title-row mark 30px, addon outlines -> var(--brand)) and deletes the two square outline languages (.sc-detail__eptile:focus-visible, .sc-addon-card:focus-visible); tokens.css retires --tile-nav/--r-tile with a comment; index.html gains theme-color meta.
- Proof matrix DESK :8902 - gate: ring radius measured 29.13px hugging the 175px Aarav swatch (ringW 179 = tile + pad), label outside the cage (r264-gate-ring-desktop.png); nav bar bare mark top-left, no tile (r264-nav-brand-desktop.png) with favicon eval icon=data-URI svg true and nav brand path present; keyboard entry (ArrowRight) rings the first stop, the nav brand button, round at 28x28 over its 24x24 box, ring dataset.on=1 (r264-keyring-first-stop-desktop.png); addons header mark legible and the purple :focus-visible cage gone where it used to wrap the whole card (before r264-before-addon-cage.png vs after r264-addons-clean-desktop.png). PHONE :8902 --touch 360x780 - gate ring rounded AND corner mark bare after retiring the L2943 gradient rule (r264-gate-ring-phone.png; the pre-retirement shot showed the old gradient tile there); home clean with tabbar, no stray boxes (r264-home-phone.png).
- Observations logged, no change made: (a) synthetic sc-card.click() does not route - activation is the custom 'sc-activate' event the card element dispatches (app.js L523 delegated listener), a native click never fires it; likewise direct location.hash='#/detail/<id>' leaves the home screen intact inside the webshot harness (hash sticks, zero errors, no .sc-detail node) pointing at renderDetail's hub-meta fetch never settling under the harness proxy; real-flow detail renders proved in earlier rounds and the drail change is the same component swap as the proven nav/addons rows, so no dedicated detail plate this round. Seed: harness detail-route repro. (b) pointer hover over addon grid cards or their install buttons does not light the ring (on stays 0); addon cards are non-focus stops by design (stops are the inner buttons) and the hover-feeds-ring path is proven on rails (r262 plates) - grid hover-ring coverage unproven either way. Seed: hover-ring coverage audit. (c) programmatic el.focus() alone still never rings without prior keyboard modality - the known gap since the r192 ruling, seed unchanged.
- Plates promoted to root: r264-before-addon-cage.png, r264-gate-ring-desktop.png, r264-gate-ring-phone.png, r264-nav-brand-desktop.png, r264-addons-clean-desktop.png, r264-keyring-first-stop-desktop.png, r264-home-phone.png.

## r265 - sub-518 phone touch sweep: six unaudited screens audited, four root fixes
- Sweep protocol: --touch 360x780 webshot run whose stepfile eval-hops location.hash across #/browse #/search #/mylist #/settings #/addons #/channels with a screenshot per stop; an injected horizontal-overflow canary (skips script/style/link/meta, tiny or invisible nodes, and any element with an overflow-x auto/scroll ancestor) reported {iw:360, sw:360, n:0, bad:[]} on ALL SIX routes - no page-level sideways leak on any audited screen.
- Plate reads: channels (full-width LIVE cards, honest fixture-clock copy), settings (token toggles, scale slider), addons (wrapping filter chips, direct-add-on door) and mylist empty state all deliberate. Settings segmented-tab edge-clipped label judged by design: the canary's scroller-ancestor walk proves the row scrolls horizontally, the crop is the affordance; left alone (fade-hint seed noted).
- Fix 1, owner shell.css .sc-main: the well becomes a column flex container and .sc-footer gains margin-top:auto. Short screens (search empty state, empty library) used to float the page footer mid-page above dead space down to the tabbar; the footer now rests on the well floor. Tall screens are untouched because an auto margin resolves to zero once content overflows. Proven on phone AND on the 1886px desktop search plate.
- Fix 2, owner shell.css .sc-browse__grid: sc-card inline-size:auto inside stretched grid cells - the r225 mylist documented deviation extended to browse. Phone previously painted one 173px landscape poster beside a dead half-column; desktop now keeps equal columns instead of fixed cards plus ragged slack. Both tiers re-shot and read.
- Fix 3, owner shell.css .sc-addons__direct-note and .sc-addons__direct-input::placeholder: raw rgba(255,255,255,0.45)/(0.35) literals bypassed the shared ink language and faded below every other muted line on the shelf; both join var(--ink3) like the rest of the app (mylist search placeholder precedent).
- Canary limitation recorded: because the canary skips scroller descendants, a leak INSIDE an internal horizontal scroller would be masked; the segmented tabs ride exactly that contract.
- Verification: post-fix re-shoot of browse/search/mylist/addons on phone plus browse/search on desktop; all six plates promoted to root (r265-browse-phone.png, r265-search-phone.png, r265-mylist-phone.png, r265-addons-phone.png, r265-browse-desk.png, r265-search-desk.png). Scratch stepfiles and sinks deleted.
- Seeds grown: .sc-games__grid shares the fixed-card-in-stretched-cell pattern (unproven, same fix shape); settings segmented-tab scroll fade hint; .sc-addons__direct border/background still raw rgba literals while its text now tokens.

## r266 - sweep part 2 clean on five routes; episode shelf stops repeating the series name
- Sub-518 sweep part 2: sources, categories, games, gallery, party shot at 360x780 through hash nav; the overflow canary answered {n:0} on all five and the visual audit found every surface deliberate - sources stacked cards with cleanly wrapping action pills, categories full-width shelves with count chip plus Browse pill, games full-bleed stretched art tiles (the r265 fixed-card-in-stretched-cell seed never manifested on phone), gallery full-width photo cards with caption bars, party honest hub-probe copy over room cards and a fifth screen proving the r265 footer floor.
- The detail-route blank-well claim is retired with evidence: real card taps ride the same bare-hash door as the old synthetic probe (app.js navigate), so the stakes were real; re-probing with the correct sc-card element selector shows t01 rendering the full hero, fact line, synopsis, episodes, cast and streams on desktop AND phone. The old miss was a probe artifact - a .sc-card class query that could never match a custom-element tag - not an app bug.
- Root fix across four owners: mock-source episodeList stopped baking the series title into every episode title, because the hero above the shelf and the chrome above the player already carry that context and the repetition clipped tile labels on every tier; hub-source wireEpisodes now passes durationMin through instead of normalizing the one fact an episode picker weighs away; the detail.js episode label priority is a real wire title, then runtime/year facts, then no label node at all since the Ep-N chip on the art names the episode; the player.js seat line drops its dangling colon for titleless episodes. Plates show clean 39m/44m/49m-style labels on both tiers and the player titlecard meta reading "Ep 1".
- Seeds grown: phone detail hero parks the info pill alone on a wrapped second row (cosmetic balance); .sc-addons__direct border/background still raw rgba literals; settings segmented-tab scroll fade hint; visible-grabbable scrollbar question; hover-preview card id path shares the sc-card tag lesson for future probes.

## r267 - manage and add join the sweep at last; the keypad speaks the moment it opens
- Sub-518 sweep completed every screen in the app: manage and add shot at 360x780 and on desktop, the overflow canary answering {n:0} on both routes at both tiers, and the visual audit finding both deliberate - manage rows carry honest PIN-state lines with cleanly wrapped action pills, add stacks the live preview tile over the form so the draft paints itself as you choose.
- Two probe lessons codified while walking the flows: sc-button emits sc-press from its inner .sc-btn click, so a host-element .click() in a probe never reaches listeners waiting on sc-press (the manage keypad first read NOMODAL for exactly this reason, same family as the sc-card class-versus-tag miss); and the NCI probe answered 403 shared_bearer_user_data_denied this round, a new failure code beside the tracked row 5074 503s, so targeted source reads stood in once more.
- Root fix in profile-manage.js: openKeypad defined render() but only ever ran it inside the key handlers, leaving a freshly opened keypad with an empty instruction line until the first digit landed; one render() call before modal.open restores it. Verified end to end: the prompt reads "Enter the PIN on Aarav." at open on desk and phone, wrong digits fail with their own sentence, 1234 advances the step, 7777 twice closes the modal with the PIN changed toast and repainted rows, and the phone modal canaries {n:0} with the keypad open.
- Seeds grown: flow probes must click inner controls, not custom-element hosts; the keypad focus ring lands on the first key at open (benign, unreviewed); manage/add desktop column layout only shot at full width, mid widths unswept.

## r268 - vertical scrollers grow a designed scrollbar skin; rails keep their arrow-and-mask ruling
- Probed before touching: the rails hide their bars on purpose (components.css carries scrollbar-width none plus a webkit display none, with the hover arrows and edge masks owning horizontal affordance), while .sc-main and .sc-modal__panel fell back to platform bars - overlay pills on current Chromium, OS-grey classics on older stacks, and nothing a mouse could grab anywhere.
- One owner block at the end of components.css now skins only the VERTICAL scrollers, :where(.sc-main, .sc-modal__panel): thin plus var(--border) over transparent through the standard properties, a 10px webkit thumb with a var(--mat-border) hover lift, and coarse pointers hide the bar outright so every phone plate keeps proving its clean geometry. A future vertical scroller joins the :where() list instead of growing another owner.
- Verified: desk computes scrollbar-width thin with the token colors rgba(255,255,255,.08) over transparent, phone computes none with gap 0 and the overflow canary {n:0}, and the scrolled desk plate shows no stray-bar regression on either tier. Headless captures overlay semantics (gap stays 0 even styled), so the visible grabbable bar is evidenced on classic-mode browsers and as a tinted flash under overlay ones - recorded as platform truth, not a defect.
- NCI answered 403 shared_bearer_user_data_denied on both the search and symbol routes this round as well; targeted source reads stood in once more beside the tracked row 5074 503s.
- Seeds grown: the overlay bar flash cannot be photographed headlessly (needs real wheel input or a classic-mode launch flag); horizontal rails still offer nothing pointer-grabbable beyond arrows and wheel; the modal panel bar stays untested at constrained heights.

## r269 - mid-width audit rules the band deliberate; the direct-add door joins the token vocabulary
- The unswept band above the 760 phone breakpoint (small-laptop 1024x768 and tablet-portrait 800x1000) was shot across home, detail, browse and settings with the overflow canary after every step: browse and settings answer {n:0} at both widths, and the 800 settings plate keeps a clean two-column desktop chrome six pixels above the breakpoint.
- Two canary flags ruled by design: the hero .sc-bill__backdrop Ken Burns overscan (and its imgs) hangs symmetrically past both edges but .sc-main clips it with overflow-x hidden and document scrollWidth never leaves innerWidth, so no scrollbar is ever born; the .sc-detail root box measures +/-32px wider than the viewport at both widths while its children align inside the box's own padding and the full-bleed hero reads as intended.
- Probe-tooling lessons recorded: a first-run dim home plate was the art-latency entrance stagger caught mid-fade, not a width defect (settled waits of 6s plus 2.5s give honest plates); a host-level sc-card click before the hub settles silently does nothing because activation rides dataset.id behind the delegated guard's early return, so route probes navigate by hash instead.
- Root cause of the token surprise: theme-sdk.js maps theme keys onto --line/--border at runtime, so the live palette repaints the tokens.css defaults; var(--line) therefore computes to the pack hue #2A2740 and joining it is pack-aware single-source behaviour, not a regression.
- .sc-addons__direct and its children swap fourteen raw literals onto existing vocabulary: the --line hairline, --ink for the four whites, and the established color-mix(in srgb, var(--ink|bg|brand) N%, transparent) idiom for every wash and tint. Computed styles prove exact equivalence after the swap: 0.03/0.05/0.1/0.07/0.45/0.6/0.65/0.12/0.3 whites and the brand 40%/12% tints all compute back to their old rgba values and the row wash to rgb(13,11,32,.35).
- The three state chips keep their hue triples verbatim on purpose: grep proves no second status surface consumes them yet, so new tokens would be premature. Live proof came from adding torrentio through the form: the row, the --bad chip and the remove button all render with the expected colors.
- NCI answered 403 shared_bearer_user_data_denied on search this round as well; one attempt logged beside the tracked row 5074 503s, targeted reads stood in.
- Seeds grown: sc-addon-card borders still ride a raw 0.05 literal off-token; hover-preview dwell and focal morph need re-probing now that settled waits are standard; the form-scoped button match used by the direct-add row probe should become a reusable stepfile snippet.

## r270 - modal chrome goes fixed: close and title survive constrained-height scrolls
- The seeded constrained-height gap became a proven defect first: with a 4000px synthetic body at 1000x560, the panel was the scroller and .sc-modal__close ended at -3646 against a panel top of 51 - the escape hatch scrolled away exactly when the body was tall enough to need it, title included.
- Root fix in components.css: .sc-modal__panel becomes a fixed-chrome flex column (overflow hidden, no double bar) and .sc-modal__body owns the single vertical scroller with overscroll-behavior contain and min-block-size 0; the r268 scrollbar-skin owner list moves .sc-modal__panel -> .sc-modal__body so the thin-bar language follows whichever element actually scrolls.
- Verified after the change on both tiers: body scrollTop reaches 3717 (desk-short) and 3828 (phone-landscape 740x360) while panelScrollTop stays 0, close and title rects stay inside the panel box at the bottom phase, document scrollWidth never leaves innerWidth, and the real addon-detail modal opened from a card click keeps close inside with a scrolling body. Plates show pinned chrome with the focus ring intact.
- Probe-tooling truths recorded: every sc-modal instance is createElement'd at its open() call site (gallery, sources, detail, profile-manage, player x3, addons), so the resting DOM holds none and stress probes must mount their own before open(); the addon grid card BUTTON is the install action and stops propagation while the card itself opens the detail modal (addons.js L623); the phone-landscape PRE run died once on a transient "no debuggable page appeared" CDP failure, the post-fix run covers the tier instead.
- NCI answered 403 shared_bearer_user_data_denied on search this round as well; one attempt logged beside the tracked row 5074 503s, targeted reads stood in.
- Seeds grown: modal action buttons can still sit below the fold in short bodies - a sticky footer for long modals is the natural next ruling; hover-preview dwell and focal morph re-probes remain pending with settled waits; sc-addon-card borders still ride a raw 0.05 literal off-token.
