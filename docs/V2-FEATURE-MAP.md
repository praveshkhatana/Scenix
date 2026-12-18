# V2 FEATURE MAP — every p81 surface, every option, where it lands in v2

Rule of this file: a p81 feature is either mapped here to a v2 home (screen, plugin, or core
module) with a wave, or it is deliberately marked CUT with a reason. Nothing exists in v2 that
is not on this map, and nothing on this map is silently dropped. Read with PORT-LEDGER.md
(core modules) and V2-DESIGN-BRIEF.md (visual contract).

Audit source: p81 worktree, branch codex/release-p81. Web UI lives in `hub/web/js/`
(screens + modules), hub API in `hub/core/` and `hub/index.js`, Android surface in `app/`.

## 1. Screen inventory (p81 `hub/web/js/screens/`)

| # | p81 screen | What it is | v2 home | Status | Wave |
|---|---|---|---|---|---|
| 1 | home.js | billboard hero, rails, continue-watching, source-health notice | shell-web/screens/home.js | LANDED (rails, gate, billboard, chips) | — |
| 2 | detail.js | title page: hero stage, cast, rating, trailer, meta, shelves | screens/detail.js | PARTIAL (hero + rails; cast/rating/trailer slots missing) | 8 |
| 3 | player.js | full player: controls, seek, audio/subtitle/source switch, stall UI | screens/player.js | LANDED wave 8 control set; wave 13: hub-backed real playback (POST /app/v1/play into a real <video>, honest status lines) when the hub answers; mock session otherwise | 8 |
| 4 | search.js | query + results grid + filters | screens/search.js | PARTIAL (query + grid; filters missing) | 8 |
| 5 | settings.js | ALL options: playback langs, addon langs, maxSources, minSizeMB, size bands, cache clear, theme, household, about | screens/settings.js | PARTIAL (profile/theme/hub/addon cards only) | 8 |
| 6 | manage.js | household list: every profile row, kind, PIN state, per-person settings entry | screens/manage.js | MISSING | 9 |
| 7 | add.js | make-a-person: live preview tile, name keypad, kids mode, age pill, PIN-before-write | screens/profile-add.js | MISSING | 9 |
| 8 | profiles.js | profile picker/gate with per-profile progress faces | screens/home.js gate | LANDED (gate + persistence) | — |
| 9 | browse.js | full catalog grid, genre/year sort | screens/browse.js | MISSING | 10 |
| 10 | categories.js | category shelves by genre | screens/browse.js (category mode) | MISSING | 10 |
| 11 | channels.js | live TV channel list with now/next | screens/channels.js | MISSING | 10 |
| 12 | list.js | My List CRUD across titles | screens/mylist.js | MISSING | 10 |
| 13 | tube.js | tube/source browsing surface | cut — superseded by Sources screen (wave 9) | CUT | — |
| 14 | games.js | games shelf surface | screens/games.js | MISSING (low value for streaming core; queued last) | 11 |
| 15 | gallery.js + immich.js | photo gallery client (immich backend) | screens/gallery.js | MISSING (optional core sidecar; hub-only feature) | 11 |
| 16 | party.js | party/sync-watch mode | screens/party.js | MISSING (needs hub presence; queued last) | 11 |

## 2. Option groups inside p81 settings.js (the "baaki options" answer)

| Group | p81 controls (settings.js) | v2 home | Status | Wave |
|---|---|---|---|---|
| Playback languages | multiRow of audio/subtitle language keys | settings > Playback | MISSING | 8 |
| Add-on languages | "Languages the addons search" multiRow | settings > Sources link | MISSING | 9 |
| Source limits | maxSources select (1..24), minSizeMB select, size bands line | settings > Sources link | MISSING | 9 |
| Cache | "Clearing it makes the hub ask its addons again..." button | settings > Storage | MISSING (mock: resets mock progress, toast) | 8 |
| Theme | pack picker, friendly name primary | settings > Theme | LANDED (5 packs, neutral names scene/dark/ember/kids/console) | — |
| Household | profile rows + admin lock (PIN) | settings > Profile card, manage screen in wave 9 | PARTIAL | 9 |
| Add-ons admin | caps.addonAdmin gate, directory, shelf, discover | Sources screen wave 9 | MISSING | 9 |
| About/version | hub version line | settings > About | PARTIAL (hub badge sentence only) | 8 |

## 3. Sources & add-ons management (the "kaha se add/manage" answer)

p81 keeps this inside settings.js against these hub endpoints; v2 gets its own screen
(screens/sources.js, wave 9) because a management list with install/configure/remove is a
screen-shaped job, not a settings row:

| Capability | p81 endpoint | v2 surface | Status |
|---|---|---|---|
| Installed add-on list + enable/disable | /app/v1/addons | Sources screen rows | MISSING |
| Vetted registry metadata | /app/v1/addon-registry | Sources screen "vetted" badge | MISSING |
| Community directory (redacted descriptors) | /app/v1/community-addon-directory | Sources > Add from directory | MISSING |
| Per-source shelf state + answer ages | /app/v1/addons/shelf | Sources row meta line | MISSING |
| Published listings discover | /app/v1/addons/discover | Sources > Discover listings | MISSING |
| Add / remove / configure add-on | addons.add / remove / addonConfigure | Sources row actions + configure modal (manifest config fields) | MISSING |
| Promote add-on to source | "is now a source here" toast path | Sources row action | MISSING |
| Paste-URL add (validate origin) | hub validates source origin | Sources > Add by URL | MISSING |

Standalone-core rule: every row above degrades honestly — with no hub, the screen lists
built-in/mock sources and says so; it never invents a directory that did not answer.

## 4. Player control set (the "player k controls kaha hai" answer)

p81 player (screens/player.js + video.js + stall.js) exposes; v2 player.js gets the same
set over mock state in wave 8, each control real against mock playback:

| Control | p81 behaviour | v2 wave 8 |
|---|---|---|
| Play/pause | toggle + chrome auto-hide/re-show | yes |
| Seek bar | optimistic target, clock jumps, buffering lands later | yes |
| Time label | current / total | yes |
| Volume + mute | slider + mute toggle | yes |
| Audio track select | stream.audio[] langs, isDefault | yes (mock audio list) |
| Subtitle select | off + langs | yes |
| Source/quality picker | copies with peers/size, switch re-seats playback | yes (mock copies) |
| Fullscreen | toggle + esc back | yes |
| Next/previous episode | series shelves | yes when detail has episodes |
| Stall honesty | WARMING UP / STALLED cards, tally | yes (mock stall script) |
| Keyboard | space, arrows ±10s, m, f, esc | yes |

## 5. Shared modules (p81 hub/web/js/) → v2 ports

| p81 module | Job | v2 home | Status |
|---|---|---|---|
| theme.js | computeScale + per-pack layout variants | shell-web app.js computeScale + sdk/theme-sdk | LANDED (scale); variants = v2 colour-only rule, spacing variants post-shell |
| features.js | feature parity flags, default ON unless pack says off | sdk/theme-sdk features block | PLANNED wave 8 (parity for detail facts: trailer/cast/rating/rate) |
| plugins.js | card/row presentation registry | design-kit sc-card/sc-rail + registry slots | LANDED shape; row plugins post-shell |
| focus.js | one focus manager, ring glide | design-kit/focus.js | LANDED |
| motion.js | reduced motion + timelines | shell-web/motion.js | LANDED |
| stall.js | stall watchdog UI | player stall cards | PARTIAL wave 8 |
| avatars/avatarapi/avatarmodal | avatar picker + paint | wave 9 profile screens | MISSING |
| profileedit + adminlock | protected-control PIN flow | wave 9 (mock: kids lock toggle) | MISSING |
| keyboard/input | entry keypad + typing target | wave 9 profile add | MISSING |
| rows/strips/widgets/nav-rail | shelf composition + rail | design-kit sc-rail | LANDED shape |
| api.js | /app/v1 client | shell-web/hub-port.js | PARTIAL (healthz only; endpoints Phase A) |
| state.js | session/profile state | app.js ctx + localStorage profile | LANDED shape |
| video.js + player controller | playback state machine | player.js mock controller | PARTIAL wave 8 |
| format.js/icons.js/dom.js | helpers | design-kit + inline | LANDED |

## 6. Wave order

- Wave 8: player control set + detail feature slots (features parity) + settings option groups
  (playback langs, cache, about) + search filters.
- Wave 9: Sources & add-ons screen (section 3) + manage/add profile screens + avatar picker.
- Wave 10: browse + categories + channels + my list.
- Wave 11: games + gallery + party (optional-core features, queued last, cut candidates
  marked here so nothing disappears silently).
- Wave 12: dual-mode source - hub-backed home/search/detail with honest
  fallback lines; mock shelf stays the floor.
- Wave 13: hub-backed playback - the player POSTs /app/v1/play and seats the
  hub copy in a real <video>; audio mix and subtitle facts on one line each.

Every wave ships with desktop + phone proofs per V2-DESIGN-BRIEF §8 before the lead deploys.