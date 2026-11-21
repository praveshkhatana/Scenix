# ScenixTube — status after the 2026-11-22 night pass

Owner rulings this pass answers: keyless only (SmartTube way, no sign-in), ads never
visible, Kids content absolute on a child profile, and **core behaviour identical in every
theme — a theme changes tokens and layout only**. Every line below was measured on the set
(Sony BRAVIA, Android 11, `192.168.0.45`) with Kid 2 active unless stated otherwise.

App version at the time of writing: **0.2-p64 / 64**, 205 unit tests, 0 failures.

## 1. What is fixed and proven

| # | Defect the owner reported | State | Evidence |
|---|---|---|---|
| 1 | "player me koi bhi option select nahi kar sakta" | **fixed.** All ten transport chips are focus stops in one row; chrome appears on UP and hides after the idle window. | `/tmp/p45_chrome.png`, log `tube-ctl: chrome shown, chips=10, focusable=10, rows=1, fitted=true` |
| 2 | "player se back karne pe different layout pe land karta hai" | **fixed.** One BACK from the player lands on the tube page in the same window. | on-set check p62: focus `com.scenix.tv.YouTubeActivity` after a single BACK |
| 3 | clips that would not play (403 cascade) | **fixed.** Every leg is fetched as a bounded range; the self-contained copy (itag 18/22) passes the caller's range through untouched. | `tube-net: GET … it=18/picture bytes=0-8388607` then `bytes=8388608-16777215`; bandwidth estimate rose 627 kbps → 25990 kbps |
| 4 | **kids fence leak** — GTA VI trailers in a child's up-next | **fixed at the source.** A child band asks `TVHTML5_KIDS` only, kids referer, no fallback client. A page opened without a profile now treats the viewer as a child. | `tube: next … via TVHTML5_KIDS → 10 cards`; `tube-gate: no profile on this intent — treating the viewer as a child (fail-safe)` |
| 5 | content limited / fixed rows | **fixed.** The page renders YouTube's own catalogue rows with YouTube's own titles, per band. | `tube-catalog: 4 row(s) from YouTube, 50 card(s)` (child); 27 rows / 231 cards (grown); `band yt_shows rendered with 16 card(s)` |
| 6 | same title twice in search, one unplayable | **fixed at the source.** De-duplicated by videoId *and* normalised title, so every surface gets one title one tile. | `TubeParse.cards` + unit tests |
| 7 | card facts missing on some surfaces | **fixed.** One shared `ShelfAdapter` card paints title + `channel · views · age` + duration pill; the console zone and the hub's tube zone now carry the same facts. | `/tmp/p58_home.png`, zone log `shelf-card: zone=youtube facts=n/n` |
| 8 | two different players | **fixed.** A ScenixTube clip opens the household player (`PlayerActivity`) with tube-only controls: Quality, Subtitles, Audio, Speed, Next clip, Save. | `/tmp/p61_chrome.png`, `tube-open: … handed to the household player at 82181ms` |
| 9 | black picture in the player | **fixed.** The player now inflates the TextureView layout; media3 1.4.1 reads `surface_type` only at inflate time. | `/tmp/p61_chrome.png` (picture visible) |
| 10 | no suggestions while watching | **fixed.** An "Up next" shelf of up to 12 tiles sits under the transport, D-pad reachable, OK swaps the clip in place. | `/tmp/p64_player.png`, `tube-next: 12 tile(s) under the film, first=…` |
| 11 | quality menu dishonest | **fixed.** The menu states what each rung really does; Auto keeps the copy that can be played to the end. | `tube-quality: … auto fits; 2160p over; 1440p over; 1080p over; 720p over`; `tube: playing … 360p itag=18 rung=Auto` |
| 12 | native home / SmartTube "removed" | **fixed.** Both packages are enabled; nothing in this pass disables them. | `pm list packages -d` returns neither `com.gathin.tvhome` nor `org.smarttube.stable` |

## 2. What is NOT fixed, with the measurement that explains it

**HD above 360p.** The free (signed-out) allowance is a window of **playback time**, not a byte
budget: an adaptive rung is granted roughly the first **60–76 seconds** and then refuses every
further range (403), while the self-contained itag 18 streams whole. Measured boundaries: itag 137
granted 21.9 MB and refused 22.0 MB (76 s vs 76.5 s of playback); itag 134 refused 2.0 MB at 70 s.
SABR is reachable keyless and serves 1080p, but caps at 60 s with
`STREAM_PROTECTION_STATUS = 2` (attestation pending); the token-minting layer SmartTube uses
(`MediaServiceCore`, `SharedModules`) is an empty submodule in the copy on this machine, and the
SABR library in `exoplayer-amzn-2.10.6` is fork-coupled to ExoPlayer 2.10.6.

Full measurement table, ranked options and the implementation plan:
[docs/design/TUBE-HD-PATH.md](TUBE-HD-PATH.md). The open question is one experiment, not a week:
whether a SABR-accepted poToken can be minted keyless.

**Tube-home density.** A tube card is a picture plus a reserved fact band, so one rail is 588 px
of a 1080 screen (≈1.8 rows). The reference draws title and meta over the thumbnail, which is how
it shows 3–4 rows. A theme-selected `overlay` caption mode is in progress; the band arithmetic and
the token plumbing are the whole change.

**Zone tile polish.** The console zone paints facts, but a tile without a duration pill shows the
runtime as a second text line; making every zone tile identical is a small follow-up.

## 3. Evidence files

Screens and dumps

- `/tmp/p45_chrome.png` — ten transport chips and the seek bar in the one player (p45).
- `/tmp/p61_chrome.png` — tube clip playing with the picture visible and the tube-specific chips (p61).
- `/tmp/p64_player.png` — the "Up next" suggestion shelf under the transport (p64).
- `/tmp/p58_home.png` — the ScenixTube home on Kid 2: YouTube's own rows, facts on every card (p58).
- `/tmp/p43e_scrolled.png` — a catalogue row with title, byline and duration pills.
- `/tmp/p43d_tree.xml`, `/tmp/p56_tree.xml`, `/tmp/p57_tree.xml` — uiautomator dumps behind the rows claims.

Logcat evidence (grep the tag, the line is quoted in the table above)

- `tube: playing … itag=18 rung=Auto ladder=5 sound=in file`
- `tube-net: GET … bytes=0-8388607` → `bytes=8388608-16777215`
- `tube: next … via TVHTML5_KIDS → N cards`
- `tube-catalog: N row(s) from YouTube, M card(s)`
- `tube-gate: no profile on this intent — treating the viewer as a child (fail-safe)`
- `tube-open: … handed to the household player`
- `tube-next: N tile(s) under the film, first=<id>`

Documents

- [TUBE-HD-PATH.md](TUBE-HD-PATH.md) — why HD stops, the SABR/poToken options, the plan.
- [../TUBE-SMARTTUBE-PARITY.md](../TUBE-SMARTTUBE-PARITY.md) — the parity table against SmartTube.

## 4. Commits in this pass

```
99995c2 player: the clip's own suggestions sit under the transport, and a tube row is a picture with a name
744420a tube: the picture reaches the panel, and Auto keeps the copy that plays to the end
0fbff28 tube: an unknown viewer is a child, and a row's card count comes from the pack
0cab5f1 tube: one player, YouTube's own rows, and a fence enforced at the source
7a5c978 tube: reachable transport, an honest quality ladder, and the kids fence at the source
```