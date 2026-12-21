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