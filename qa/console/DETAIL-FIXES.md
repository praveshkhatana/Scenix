# Console title page — three measured defects

Device: Sony BRAVIA VU1, `192.168.0.45:5555`, Android 11, 1920×1080, interface zoom 150 %.
Backend: the TV's own standalone API on `http://192.168.0.45:8787` (no hub paired).
Title under test: *Game of Thrones* (`imdb:tt0944947`) — 8 seasons, 73 episodes, 92 % match.
Build under test (before): the installed build at HEAD `928165a`. **No APK was installed for these
changes**, so every "before" below is device-measured and every "after" is a recipe, not a claim.

Proof images are in this folder; the node dumps were taken with
[`scripts/detailfix-nodes.py`](../../scripts/detailfix-nodes.py), which prints every labelled view
with its bounds plus `FOCUSED` / `STOP` flags — a focus chain read from the view tree rather than
guessed from a screenshot.

---

## D1 — Game theme: header promises seasons, page has none

**Symptom (measured).** On the Game (`scenix-ps5`) title page the header reads `SEASONS 8 ·
EPISODES 73`, `MATCH 92 %`, overview filled — and there is no season strip and no episode anywhere
on the page. The whole page exposes exactly two focus stops:

```
FOCUSED STOP TextView   PLAY          [1113,654][1800,783]
           STOP TextView ✓ IN MY LIST [1113,766][1800,874]
```

Six presses of DOWN leave focus on `✓ IN MY LIST` — there is nothing to go to.
See `D1-before-game.png`, `D1-before-game-down6.png`.

**The comparison that isolates it.** Same device, same title, same backend, theme switched to Dark
(`scenix-dark`) through Settings → Theme: the page scrolls and carries Cast, then the Episodes
selector — `Season 1 … Season 7` chips, `Season 1 · 10 episodes`, and landscape stills whose
descriptions read `Season 1, episode 3, Lord Snow, play episode`. See `D1-before-dark.png`,
`D1-before-dark-episodes.png`, and this excerpt of the node dump:

```
STOP FrameLayout [1502,0][1806,280] desc='Season 1, episode 3, Lord Snow, play episode'
-    TextView     [1550,494][1806,524] text='Season 1 · 10 episodes'
-    TextView     [114,562][340,642]  text='Season 1'
```

So the data layer was never in question: the API hands the same 73 episodes to both packs
(`GET /app/v1/meta/imdb:tt0944947?type=series&profile=viewer` → http 200, 181,374 B,
`.item.episodes.length == 73`). The difference is one branch.

**Root cause.** `DetailActivity.kt:229-233` routes any FOCUSED_HUB pack (the console family, except
Kids) into `paintConsole()` and returns:

```kotlin
if (theme.homeLayout.hero == HomeLayoutSpec.Hero.FOCUSED_HUB &&
    app.theme.homeLayout.family != HomeLayoutSpec.Family.KIDS) {
    paintConsole(record)
    return
}
```

Every other pack falls through to the path that ends at `episodeList(content, episodes, theme,
resumeSeason)` (`DetailActivity.kt:632`), plus `castRow` and `relatedRow`. `paintConsole()`
(`DetailActivity.kt:643`) composes the stage — backdrop, washes, hairline split, fact columns, the
PLAY STATUS plate, the key legend — calls `setContentView(root)` and stops. It never asks for
`episodeList`, `castRow` or `relatedRow`. Nothing in it can scroll either: the root is a plain
FrameLayout sized to the screen.

This arrived with `eb624e0` ("Content detail steps onto the console stage itself"), which re-wrote
the console title page as the game page and left the selector behind. The suspects named in the
brief are not the cause: the `if (seasons.isEmpty()) return` guard at `DetailActivity.kt:1193` was
never reached from the console page, and the season-navigation handlers (tab arrows,
`focusSeason`) only exist inside `episodeList`, which the console page never called.

**Fix.** Keep the stage exactly one screen tall — that is what the reference composition asks for —
and put the picker below the fold, in a page that can scroll to it:

- `paintConsole()` now builds `page = LinearLayout(vertical)` holding the stage at
  `displayMetrics.heightPixels`, then a padded band that calls the **same `episodeList`** every
  other pack uses. The component keeps its paging (60 tiles + `Load more`), its season switching and
  its halo-safe focus plates; the look stays in this pack's language because `episodeList` is
  already token-driven (`radius("card")`, `theme.brand`, `focusStyle == "glow"` → the ps5 glow).
  Only the section head is written in the console's own micro-label grammar: letterspaced
  `EPISODES` over a 1 px hairline of the same `argb(46,255,255,255)` the page divider uses.
- `episodeList` grew two optional parameters, both defaulting to today's behaviour, so no other
  pack changes: `head` (who writes the section title) and `onTabUp` (where UP from the season strip
  goes). It now returns a function that steps the remote inside the selector.
- Focus routing is stated, not guessed. The console plates paint their own keyline instead of using
  `Focus.attach`, so each plate now answers DOWN by calling that returned function (season strip
  first); UP out of the season strip returns to PLAY.

**After — measured on build #4** (`lastUpdateTime=2026-11-19 07:26:49`, installed by the lead; the
on-device `versionName` is still `0.2-p6`, so build identity comes from that timestamp):

| | before (build #3) | after (build #4) |
|---|---|---|
| focus stops at rest, Game | 2 — `PLAY`, `✓ IN MY LIST` | 2 at rest, because the picker sits below the fold and uiautomator only reports what the window realises; **DOWN once → 10 stops**, DOWN twice → **12 stops** |
| DOWN × 6 from `PLAY` | stuck on `✓ IN MY LIST [1113,766][1800,874]` | DOWN 1 → season strip, DOWN 2 → `Season 1, episode 1 … play episode` |
| season strip | none | `EPISODES [120,380][250,406]`, `Season 1 · 10 episodes [1577,380][1800,406]`, chips `Season 1 [120,430][338,508]` … `Season 8 [1772,430][1800,508]` |
| episode tiles | none | `Season 1, episode 1, Winter Is Coming, play episode [147,559][813,1080]`, `…episode 2, The Kingsroad [837,559][1485,1080]`, `…episode 3, Lord Snow [1527,559][1800,1080]` |

`D1-after-game-rest.png`, `D1-after-game-strip.png`, `D1-after-game-episodes.png` and the paired node
dumps (`detailfix-D1-after-game-nodes.txt`, `detailfix-D1-after-game-down2-nodes.txt`) in this folder.
The screenshot shows the band inside this pack's language: ps5-blue selected `Season 1` pill
(`radii.chip = 999`, `theme.brand`), rounded stills on `radius("card")`, the pack's glow halo around
the focused tile, `E01/E02/E03` badges, title + synopsis lines. Nothing new was invented — it is the
same `episodeList` every other pack already calls.

**Dark regression check — clean.** Same title, Dark theme, build #4: 8 stops at rest (`Play`,
`✓ In My List`, `‹`, `▶ Trailer`, `Mark as seen`, `Like`, `Love`, `Dislike`), then after scrolling
the same three episode tiles as before the change and the same `More like this` / `Cast` rows:

```
STOP FrameLayout [122,0][770,280]    desc='Season 1, episode 1, Winter Is Coming, play episode'
STOP FrameLayout [812,0][1460,280]   desc='Season 1, episode 2, The Kingsroad, play episode'
STOP FrameLayout [1502,0][1806,280]  desc='Season 1, episode 3, Lord Snow, play episode'
FOCUSED STOP FrameLayout [114,427][469,984] desc='Stranger Things, 2016, open details'
```

See `D1-after-dark.png`, `D1-after-dark-episodes.png`, `detailfix-D1-after-dark-nodes.txt` — compare
against `D1-before-dark-episodes.png` from build #3.

**Not yet on the console page:** Cast and `More like this`. They were never part of the stage and I
did not add them silently in this pass; the band is what the defect asked for. Worth a follow-up slot
if the reference composition wants them.

---

## D2 — the ≡ key promised OPTIONS and opened Settings

**Symptom (measured).** The legend painted at the foot of the console title page is verbatim
`≡ OPTIONS · ⏎ SELECT · ← BACK` (`DetailActivity.kt:936`). Pressing `KEYCODE_MENU` there opened the
app's Settings screen: after the press, `mCurrentFocus=Window{… com.scenix.tv/.SettingsActivity}`,
and the dump showed `desc='Theme. Game · Console Scene. This TV look; shared where supported'` with
the row `24 settings · 5 panels`. See `D2-before-menu-settings.png`. ShelfActivity already fixed this
class of bug for its own `≡ SECTIONS` legend (`ShelfActivity.kt:928`: *"a key that promises one door
and walks you through another"*).

**Faisla — the key does what the legend says.** Two honest options existed: rewrite the legend word
to `SETTINGS`, or make MENU open title options. Rewriting the copy would have been true and cheap,
but it would also have made a title page's only menu key open *application* settings — a door that
belongs to the app bar and to the sections rail, not to one film. And the console page had a real
hole behind that word: Trailer, Mark-as-seen, Like, Love and Dislike are standard actions on every
other pack's title page (they feed the same hub taste record), and on the console stage they had no
row, no key, and no way in at all. So the legend keeps its word and the word becomes true.

**Fix.** MENU on a console title page now opens `openConsoleOptions()` — the title's own panel —
with Settings as one row inside it, exactly the arrangement ShelfActivity uses for its rail
("Settings stays where it always was, as a door inside that panel"). The panel holds: `MARK AS SEEN`
/ `✓ SEEN`, `LIKE`, `LOVE`, `DISLIKE`, `TRAILER`, `SETTINGS`. Same optimistic-then-confirm contract
as the pills elsewhere (`api.setSeen`, `api.react`, `api.trailer` → TrailerActivity, toast when a
title has no trailer). BACK or MENU again closes it and returns focus to whatever opened it; while
it is up the panel owns the D-pad, so UP/DOWN walk its rows and LEFT/RIGHT cannot walk focus behind
the scrim.

The gate is the *same* test `paint()` uses (`hero == FOCUSED_HUB && family != KIDS`), so the key
belongs to the page that actually paints that legend — Kids keeps its wall page untouched.

**No new visual language.** Console tokens only: `c.surface` panel with a 1 px `c.line` rim, plates
of `Views.rounded(..., px(2f), px(2f), …)` — the same two-pixel keyline grammar as the action boxes
above it (white 2 px keyline focused, `c.lineStrong` when the mark is on) — a letterspaced `OPTIONS`
micro-label and a hard hairline lifted from the PLAY STATUS plate above it. Nothing from
`SettingsActivity.kt`, `plugins/nav/**`, `PhoneRemote`/`RemoteSession` or `strings.xml` was touched,
and no shared options component needed to change, so nothing outside this file moved.

**After — measured on build #4.** One `KEYCODE_MENU` press on the Game title page, no other key:

```
-        TextView   [1185,197][1601,223]   text='OPTIONS'          (panel head)
FOCUSED STOP TextView [1155,258][1800,354] text='MARK AS SEEN' desc='MARK AS SEEN'
STOP     TextView  [1155,369][1800,465]    text='LIKE'
STOP     TextView  [1155,480][1800,576]    text='LOVE'
STOP     TextView  [1155,591][1800,687]    text='DISLIKE'
STOP     TextView  [1155,702][1800,798]    text='TRAILER'
STOP     TextView  [1155,813][1800,909]    text='SETTINGS'
```

- UP from the first row: focus stayed on `MARK AS SEEN` — the panel holds its own D-pad, nothing
  leaks behind the scrim.
- DOWN × 5 → `SETTINGS` row; one ENTER → `mCurrentFocus=…com.scenix.tv/.SettingsActivity`, so the
  Settings door is one press from the legend key (`D2-after-settings-door.png`).
- BACK inside Settings: focus returned to the `SETTINGS` row of the panel, still open; another BACK
  closed the panel and put focus back on the episode tile that had opened it.

Evidence: `D2-after-options.png`, `D2-after-settings-door.png`, `detailfix-D2-after-options-nodes.txt`.

**Open in every theme, in one press.** In build #4 the panel is gated to the console family (the pack
that paints the `≡ OPTIONS` legend). The tree now carries the generalisation the review asked for —
MENU answers on every pack's title page, including Kids, where Trailer / seen / reactions previously
had no row at all — and the panel repaints itself from the *active pack's* tokens instead of the
console constants: `theme.surface` + `theme.line` + `theme.radius("card")` shell, `theme.ink` labels,
`theme.surface2` fill with a `theme.focusRingColor` keyline of `theme.focusRingPx` width when a row is
focused, and wording in each pack's voice (`Trailer` on Scene, `TRAILER` on the console stage). The
console pack keeps its two-pixel plate grammar. That half is compiled
(`compileFullReleaseKotlin` → BUILD SUCCESSFUL) but **not installed**, so its Game/Dark/Kids/Scene/
Ember readability proof belongs to the build #5 round.

---

## D3 — blank thumbs in the player's Episodes sheet

**What the server actually holds.** The exact thumb the brief asked about, S1E3 *Lord Snow*, is
present and healthy:

```
GET /app/v1/meta/imdb:tt0944947?type=series&profile=viewer   http=200 size=181374
  .item.episodes = 73; every episode object carries [episode, releasedAt, season, synopsis, thumb, title]
https://episodes.metahub.space/tt0944947/1/3/w780.jpg   301 → image.tmdb.org/t/p/w780/8HjOlb4slc1xusMgOtoNpxuTgSI.jpg   http=200 54,223 B
https://episodes.metahub.space/tt0944947/1/3/w300.jpg   http=200 11,813 B   (the rung the sheet asks for)
https://episodes.metahub.space/tt0944947/1/1/w300.jpg   http=200 10,584 B   https://…/1/1/w780.jpg 200 49,709 B
```

No 404, no empty `thumb` field. So this is not a missing-artwork case and an honest placeholder
would have been painting a hole that does not exist in the data.

**Measured on device.** Opened GoT S1E1 in the player, pressed the Episodes icon and sampled twice:

- `D3-sheet-reading.png` (immediately): the panel has no rows yet — it says `Reading the episode
  list…`, because the sheet fetches its own meta before it can paint anything.
- `D3-sheet-filled.png` (+8 s, same open): **E01–E06 all carry their stills**, including
  `E03 · Lord Snow`. Nothing is blank after the sheet settles.

The Detail page's own rail shows the same set correctly at both sizes (`D1-before-dark-episodes.png`
— E01, E02, E03 all painted).

**Verdict, with the caveat that matters.** A single-row gap in one frame of one capture is the
request window, not broken data: each still costs two HTTPS round trips (metahub `301` → tmdb), the
sheet asks for six or more at once, `BrowseImages` runs three workers plus a single tiny pool, and
this was captured while the same box was buffering a 720p torrent. A row whose second hop had not
returned reads as a dark navy tile for the moment of the capture.

**The honest weakness worth fixing separately (not mine, needs sign-off).** In
`core/BrowseImages.kt`, a failed or timed-out image load never clears the placeholder and never
retries, so *that* case — a network hiccup, not missing art — leaves a permanently empty card until
the page is rebuilt. `cacheKey(url, targetWidthPx)` also keys on the **clean** URL plus the size
bucket, so a still first fetched at `w300` for the player sheet can be reused for a 648 px detail
card in the same bucket: blurry, not blank. Both are one-file changes inside `BrowseImages.kt`, which
I did not touch because it is shared with every other surface.

---

## What changed in the repo

- `app/src/main/java/com/scenix/tv/DetailActivity.kt` — +278 / −9 (the only source file touched).
- `scripts/detailfix-nodes.py` — new QA helper: dumps every labelled view off the TV with bounds and
  `FOCUSED`/`STOP` flags, so a focus chain can be read as data.
- `qa/console/*.png`, `qa/console/*-nodes.txt` — the before/after proof above.

Compile: `./gradlew compileFullReleaseKotlin --rerun-tasks` → BUILD SUCCESSFUL, no new warnings from
`DetailActivity.kt`. D1 and D2 were then installed by the lead as build #4 (`lastUpdateTime`
`2026-11-19 07:26:49`) and measured on the TV. The only part not on the device is the cross-theme
panel generalisation described under D2, which is queued for build #5.

---

## Device state after this round

- App theme restored to **Game (`scenix-ps5`)** through Settings → Theme on the TV; hub setting
  restored with `PUT /app/v1/settings {"theme":"scenix-ps5"}` → `http=200`, readback
  `hub theme = scenix-ps5`. Both are back where they were before I started.
- App left on `DetailActivity` for `imdb:tt0944947` with the options panel closed, focus on the E01
  episode tile. Nothing was played; no adult title was opened.
- Not installed: the token-driven cross-theme panel generalisation (tree only, compiles clean).
- Console page still has no Cast / `More like this` rows — a deliberate omission, listed above as a
  follow-up rather than a silent addition.

---

## How these measurements were taken (repeatable recipe)

Keycodes on this TV remote: `19` UP, `20` DOWN, `21` LEFT, `22` RIGHT, `23` DPAD_CENTER (this is what
actually activates a focused card), `82` MENU, `4` BACK. `ENTER` (`66`) does nothing on most cards.

Deterministic entry to the title page - `DetailActivity` is not exported, so `am start -n` raises
`SecurityException`, and while the app is already running a `VIEW` intent lands on the task's top
activity instead of routing:

```
adb -s 192.168.0.45:5555 shell am force-stop com.scenix.tv
adb -s 192.168.0.45:5555 shell am start -a android.intent.action.VIEW -d "tv://detail/imdb%3Att0944947"
sleep 6; adb -s 192.168.0.45:5555 shell input keyevent 23   # pick the focused profile
```

Two dump traps worth knowing before reading a number off this page:

- uiautomator does **not** report children of a ScrollView that sit below the fold, so a fresh Game
  page reads "2 stops at rest" even though the picker exists - dump again after one DOWN.
- The Settings → Theme picker dialog never appears in a dump at all (read it off `screencap`), and
  changing theme force-restarts the app to `ProfilesActivity`. PlayerActivity returns zero nodes
  because its video surface never idles - screenshots only there.

Hub side, for restoring settings without touching the TV UI:
`POST /app/v1/settings/unlock {"pin":"1234"}` returns `adminSession` **in the body**; resend it as the
header `x-scenix-admin-session: <token>` with the same User-Agent on `PUT /app/v1/settings`. A cookie
jar does not work. Read back with `GET /app/v1/settings` before claiming anything changed.

---

## Build #5 (p8) cross-theme battery — measured 2026-11-19 14:05-14:45

Build identity: `versionName=0.2-p8`, `lastUpdateTime=2026-11-19 13:12:13` (the lead's install).
One MENU press on `tv://detail/imdb%3Att0944947`, profile Viewer, per pack; screenshots and dumps in
this folder under `detailfix-p8-*`.

| pack | head | rows (bounds of first row) | one-press? | file |
|---|---|---|---|---|
| Scene | `Options` + title echo | `Mark as seen` [1418,352][1848,416] | yes | `detailfix-p8-scene-options.png` |
| Kids | `Options` + title echo | `Mark as seen` [1430,352][1860,416] | **yes** (Kids page shows no inline Trailer/seen pills at all, so this is the only door) | `detailfix-p8-kids-options.png` |
| Ember | `Options` + title echo | `Mark as seen` [1414,353][1844,417] | yes | `detailfix-p8-ember-options.png` |
| Console (Game) | `OPTIONS` caps | `MARK AS SEEN` [1410,352][1840,416] | yes | `detailfix-p8-console-options.png` |

Readability verdict: each panel paints itself from the pack's own tokens — Kids is a yellow card with
dark ink and a pill keyline, Ember dark-brown editorial, Scene dark cinematic, Console a hard-cornered
two-pixel plate in caps. No pack renders it as plain notepad text, and no label collides with the
title echo in the head. On the console page the panel's `OPTIONS` head matches the page legend
`≡ OPTIONS` at [1552,1023][1630,1041] — the promise and the key now agree on every pack.

### Seen write-back, proven end to end (not just "code path")

```
panel row  : Mark as seen  → CENTER → BACK → MENU reopen → '✓ Seen'  [1418,352][1848,416]
hub readback: GET /app/v1/meta/imdb%3Att0944947?type=series&profile=viewer → item.seen = True
un-mark     : CENTER on '✓ Seen' → hub readback item.seen = False   (state left clean)
```

Reaction switch, same panel: `✓ Like` focused (`detailfix-p8-liked-nodes.txt`) → DOWN + CENTER →
`✓ Love` focused and the Like row back to plain `Like` (`detailfix-p8-loved-nodes.txt`,
`detailfix-p8-like-to-love.png`); pressing Love again cleared it (`reaction = None` on the hub).

Label timing nuance found while measuring: the reaction rows repaint in the hub callback
(`runOnUiThread { … repaint() }`), so they change the moment the answer lands. The seen row only
repainted when focus moved off it or the panel was rebuilt — a press did not visibly flip it for
~1-5 s. Fixed in the tree by calling `repaint()` straight after the optimistic flip, next to the
record write, so the ✓ appears on the press like every other pill in the app.

### New defect found on p8: the panel leaks on every non-console pack

Symptom measured on Ember: MENU up, BACK down → focus returns to the `PLAY` plate, but the panel's
rows are **still attached and still drawn** — one full set of six rows sitting over the page
(`detailfix-p8-panel-leak-after-back.png`, `…-nodes.txt`). A second MENU adds another copy: on Scene
the dump showed **twelve rows at identical bounds**, e.g. both `✓ Seen` and `Mark as seen` at
[1418,352][1848,416], with two scrims dimming the page.

Root cause, `DetailActivity.kt` `closeTitleOptions()`: removal went through
`consoleShell?.removeView(scrim)`. `consoleShell` is only assigned by `paintConsole()`, so on the wall
packs (Scene / Kids / Ember / Dark) the host is the window's `android.R.id.content` frame and the call
was a no-op on a null shell; `titleOptions = null` then let the next MENU stack another panel. The
differential proves it: on the console pack, where `consoleShell` exists, **0 rows remain attached
after BACK** in the same build (`detailfix-p8-console-after-back-nodes.txt`) versus 1 ghost set on
Ember.

Fix in the tree (not installed): remove from whatever host actually holds it —
`(scrim.parent as? ViewGroup)?.removeView(scrim)` — which is pack-independent by construction. To be
re-measured after the next install: BACK on Ember must leave 0 rows attached, and MENU/BACK/MENU must
never produce more than six rows at those bounds.

### Also noted on p8

- Selecting a theme force-restarts to `ProfilesActivity` (as before); profile re-select is required
  before the local API answers, and every pack-switch in this battery was done that way.
- The first MENU press after landing on Ember's detail page did nothing; the second opened the panel,
  and a clean repeat of the recipe (fresh deep link, single MENU at +8 s) opened it in one press
  (`/tmp/ember-retry.txt`: 1 panel). Not reproduced, so not claimed as a defect — recording it so a
  future "MENU doesn't open" report isn't assumed to be my panel logic.
- The new ScenixTube sign-in plate lives in `YouTubeActivity`'s rails, not on these four home pages:
  a Game-pack home dump (`ShelfActivity`) contains no `Sign in` / ScenixTube rail text. Untouched by
  this battery.

### Counting tool for the re-test

`scripts/detailfix-panel-count.py <nodes.txt> [--expect=closed|--expect=open]` prints
`rows=<n> heads=<n> verdict=clean|closed|STACKED` per dump. Rows are matched by label and by x1 >
1390 (the panel is right-anchored on every pack, so the page's own pills never count), heads by the
`Options/OPTIONS` caption above y=500 - the console page's `≡ OPTIONS` legend sits at y≈1023 and is
deliberately not counted. Validated against the p8 dumps above: first-open Scene/Kids/Ember/Console =
`rows=6 heads=1`; the stacked Scene pair = `rows=12 heads=2 STACKED`; console after BACK =
`rows=0 heads=0 closed`; Ember after BACK = `rows=6 heads=1`, which is the leak and is flagged with
`--expect=closed`.

---

## Build #10 (p10) leak re-test — measured 2026-11-19 17:08-17:25

Build identity: `versionName=0.2-p10`, installed `2026-11-19 17:0x` by the lead, dex markers verified
against HEAD (`7ae491d` carries the host-agnostic `removeView` and the immediate `repaint()`).
Everything below was counted by `scripts/detailfix-panel-count.py`, never by eye.

| pack | MENU opens | after BACK | MENU/BACK/MENU/BACK/MENU loop | seen label flip |
|---|---|---|---|---|
| Ember · Editorial | `rows=6 heads=1 clean` | `rows=0 heads=0 closed` | max `6 rows / 1 head`, never stacked | `✓ Seen` present at **+0.5 s**, focus never left the row |
| Scene · Scene | `rows=6 heads=1 clean` | `rows=0 heads=0 closed` | max `6 / 1` | - |
| Console · Game (ps5) | `rows=6 heads=1 clean`, caps labels (`MARK AS SEEN … SETTINGS`) | `rows=0 heads=0 closed` | max `6 / 1` | `✓ SEEN` at **+0.5 s**; second press → `MARK AS SEEN` also at +0.5 s |

p8 baseline for the same measurements: Ember after BACK `rows=6 heads=1` (a whole ghost panel still
attached), Scene after a reopen `rows=12 heads=2` (two stacked panels). On p10 both are `0 / 0`. So the
leak is fixed on every pack, including the one that had always behaved (`consoleShell` host) - the fix
is now host-independent by construction rather than accidentally right.

Head count is the honest proxy for scrim count: the scrim is an unlabelled full-screen FrameLayout so it
never appears in a dump as its own line, but exactly one head caption is created per panel, and no dump
in this battery showed more than one.

Seen write-back stays correct under the faster paint: the console row read `✓ SEEN` immediately after
CENTER and `MARK AS SEEN` immediately after the second CENTER, and hub readback afterwards was
`seen=False reaction=none` - nothing left marked from testing.

Final device state: theme **Game · Console Scene**, `DetailActivity`, panel closed (`rows=0 heads=0`),
focus on the `PLAY` plate [1113,654][1800,783], page legend still `≡ OPTIONS / ⏎ SELECT / ← BACK`, no
playback started. Screens: `detailfix-p10-{ember,scene,console}-*.png`, `detailfix-p10-final-state.png`.

One measurement caveat worth recording: bounds in p8 and p10 dumps differ (panel rows 64 px tall on p8,
96 px on p10; width 430 vs 645 = exactly `theme.px(430f)` at each scale) although `openTitleOptions()`
is unchanged between them - the TV's text/zoom scale moved between the two batteries. Row and head
counts are unaffected, which is why the counting tool matches labels rather than x-positions.
