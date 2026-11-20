# SmartTube → ScenixTube parity spec (implementation-grade)

Source: shallow clones at /tmp/SmartTube + /tmp/MediaServiceCore (owner-supplied repo github.com/yuliskov/SmartTube).
Path legend — `MSC…` = `/tmp/MediaServiceCore/youtubeapi/src/main/java/com/liskovsoft/youtubeapi/…`; `MSI…` = `/tmp/MediaServiceCore/mediaserviceinterfaces/src/main/java/com/liskovsoft/mediaserviceinterfaces/…`; `ST…` = `/tmp/SmartTube/common/src/main/java/com/liskovsoft/smartyoutubetv2/common/…`; `ours…` = `app/src/main/java/com/scenix/tv/…`. All SmartTube claims carry file:line from that clone.

## 1. FEATURE MAP

| # | SmartTube feature | How SmartTube does it (endpoint + param, ref) | ScenixTube today | Verdict |
|---|---|---|---|---|
| 1 | Sign-in (device code) | `POST youtube.com/o/oauth2/device/code` + `/o/oauth2/token`, grant `…/grant_type/device/1.0`, scope `gdata+yt-paid-content`, `model_name="ytlr::"` (`MSC auth/V2/AuthApi.java:28`, `AuthApiHelper.java:7-13`) | same ladder + scraped TV client id/secret (`ours core/TubeAuth.kt`) | have |
| 2 | Multi-account switch | `POST /youtubei/v1/account/accounts_list` w/ `accountReadMask` (`AuthApiHelper.java:16`) | one token only | missing |
| 3 | Home = mood-board shelves | `POST /browse {"browseId":"default"}` (`BrowseApiHelper.kt:16`), TV ctx adds `"tvAppInfo":{"appQuality":"TV_APP_QUALITY_FULL_ANIMATION","zylonLeftNav":true}` (`AppClient.kt:14-15`) | no home browse; category rails only (`YouTubeTubePlugin.kt:764-775`) | **missing** |
| 4 | Shelf "more" pagination | `"continuation":"%s"` (`BrowseApiHelper.kt:201-204`), pre-fetch loop (`BrowseService2.kt:86-96,550-559`) | none (single page, cap 24) | missing |
| 5 | Shorts row | `/reel/reel_watch_sequence` seedless `params:"CA8%3D"` (`BrowseApi.kt:83,91`) | none | missing |
| 6 | Subscriptions feed | `{"browseId":"FEsubscriptions"}` (`BrowseApiHelper.kt:37`), Live/Past re-sort (`BrowseService2.kt:86-96`) | read-only shelf when signed in | partial |
| 7 | Subscribed-channels browser | `FEsubscriptions → getTabs() → ChannelListMediaGroup`, sortable (`BrowseService2.kt:109-136`) | none | **missing** |
| 8 | Subscribe / unsubscribe | `POST /youtubei/v1/subscription/subscribe` & `/unsubscribe`, `"channelIds":["UC…"]` (`ActionsApi.java:30,34`) from card menu + player button | none | **missing** |
| 9 | Watch-Later add/remove | `/playlist/get_add_to_playlist {"videoIds":[…]}` → first playlist = WL → `/browse/edit_playlist ACTION_ADD_VIDEO / REMOVE_VIDEO_BY_VIDEO_ID` (`PlaylistApi.java:17,21`; `PlaylistApiHelper.java:6-12`) | local list only, keyless read of discovered WL id | partial (no write) |
| 10 | Liked / Favorites lists | ids `VLLL` liked, `VLFL` favorites, `VLWL` watch-later (`BrowseApiHelper.kt:11-14`) | none | missing |
| 11 | My playlists shelf | `{"browseId":"FEplaylist_aggregation"}` (`BrowseApiHelper.kt:47`) | none | missing |
| 12 | Like / dislike video | `POST /youtubei/v1/like/{like,removelike,dislike,removedislike}` body `"target":{"videoId":…}` (`ActionsApi.java:14-26`) | none | **missing** |
| 13 | Save/un-save foreign playlist | `/like/like` + `/like/removelike` with `"target":{"playlistId":…}` (`PlaylistApi.java:28,35`) | none | missing |
| 14 | Create/rename/reorder/delete playlist | `/playlist/create`, `/browse/edit_playlist ACTION_SET_PLAYLIST_NAME/_VIDEO_ORDER`, `/playlist/delete` (create/delete use WEB client) | none | missing |
| 15 | Server History read | `{"browseId":"FEhistory"}` (`YouTubeContentService.java:198-209`) | read w/ token | partial |
| 16 | Resume position IN THE CLOUD | `GET /api/stats/playback?ns=yt&ver=2&final=1&docid=…&cpn=…` then `GET /api/stats/watchtime?…&st=…&et=…` — watchtime only after a playback record (`TrackingApi.java:17,34,50`) | local position only | **missing** |
| 17 | Pause/resume/clear history+search | `/history/pause_watch_history`, `/resume_watch_history`, `/clear_watch_history`, `/clear_search_history` (`ActionsApi.java:38-50`) | none | missing |
| 18 | Search + filters | `POST /youtubei/v1/search {"query":…,"params":<proto>}`; type-video `"EgIQAQ%3D%3D"`, live `"EgJAAQ%3D%3D"`, 4K `"EgJwAQ%3D%3D"` etc. (`SearchFilterHelper.java:54-67`) | keyless search, no params | partial |
| 19 | Search paging + suggestions | continuation (`SearchApi.java:27`); suggest `clients1.google.com/complete/search?client=youtube-lr…` (`SearchApi2.java:13-16`) | none | missing |
| 20 | Up-next / autoplay rows | `POST /next {videoId…}` + continuation (`WatchNextApi.kt:14-27`) | implemented incl. autoplay block | **have** |
| 21 | "Not interested"/"Don't recommend channel" | `POST /youtubei/v1/feedback` with per-card feedbackTokens (`FeedbackApi.java:16`) | none | missing |
| 22 | Block channel (local) | `BlockedChannelData.java` profile-aware, filtered in `Video.java:707,868-877` | none | missing |
| 23 | Category screens | `FEtrending`, `FEtopics_{sports,live,movies,music,gaming,news}`, `FElibrary`, `FEmy_youtube` (+WL `"cAc%3D"`), `FEwhat_to_watch` (`BrowseApiHelper.kt:17-53`) | music/gaming via curated channel ids; others search-faked | partial |
| 24 | Channel page tabs | Home `EghmZWF0dXJlZPIGBAoCMgA%3D`, Videos `EgZ2aWRlb3PyBgQKAjoA`, Shorts `EgZzaG9ydHPyBgUKA5oBAA%3D%3D`, Live `EgdzdHJlYW1z8gYECgJ6AA%3D%3D`, Playlists `EglwbGF5bGlzdHPyBgQKAkIA`, Releases `EghyZWxlYXNlc_IGBQoDsgEA`, Community `Egljb21tdW5pdHnyBgQKAkoA`, in-channel search `EgZzZWFyY2jyBgQKAloA` (`BrowseApiHelper.kt:23-30`) | we open videos only | **missing** |
| 25 | Guide (sidebar channels) | `POST /youtubei/v1/guide` w/ TV UA + Referer `https://www.youtube.com/tv` (`BrowseApi.kt:75`, `DefaultHeaders.kt:74,85`) | static left rail | missing |
| 26 | Local playback queue | Playlist.instance() local, ADD_TO_QUEUE/PLAY_NEXT | queue exists in player | have |
| 27 | Per-section content hiding | flags → `MediaGroupOptions.removeShorts/removeLive/removeWatched/removeMixes` per group type (`MediaGroupOptions.kt:20-36`) | none | missing (cheap, high value) |
| 28 | Kids category | §2 below | kids profile changes row order only | partial |
| 29 | Child mode UI lockdown | §2 below | none | missing |
| 30 | Ads | nothing stripped — §4 | same situation | parity by omission |
| 31 | SponsorBlock / DeArrow segment skip | `SponsorBlockController.java:103,146-156,170` (on by default) | none | missing (users read this as "ad block") |

## 2. KIDS / PER-PROFILE GATING

**SmartTube does not use InnerTube restricted-mode params at all** — `enableSafetyMode:false,lockedSafetyMode:false` hardcoded (`AppClient.kt:8-11`, `QueryBuilder.kt:185-186`). Two separate mechanisms:

**(a) Kids category** — real TV shelf set:
- browseId **`FEkids_home`** (+params variant) (`BrowseApiHelper.kt:31-32`); response shape `kidsHomeScreenRenderer.anchors → anchoredSectionRenderer` (`BrowseHelper.kt:211-216`).
- ⚠ `Constants.kt:211`: *"TV KIDS not exists anymore. It has been merged with TV client!"* — today `FEkids_home` is asked with the ordinary TV client envelope; only the browseId gates.
- (b) **Child mode** = UI lockdown + anonymous playback: setting `GeneralData.java:67/385-391`, gate `enableChildMode()` `GeneralSettingsPresenter.java:739-780` whitelists only History/User playlists/Subscriptions/Channel uploads + queue ops; forces PLAYBACK_MODE_LIST; player: `service.allowRestrictedVideos(!isChildModeEnabled())` before every /player (`VideoLoaderController.java:259`) → **anonymous /player when restricted content disallowed**; up-next cut to playlist-only (`SuggestionsController.java:404`); autoplay disabled (`VideoLoaderController.java:132`).
**(c)** Only per-user filter = blocked channels (`BlockedChannelData.java`, applied `VideoGroup.java:484-494`). No kids whitelist server-side; no maturity fields parsed.
**(d)** Search gating params available (`SearchFilterHelper.java:54-67`).

**Rule for ScenixTube:** one `kidsGate` consulted by all four call sites (feed, search, next-related, account rows). Concretely: `FEkids_home` instead of `default` for home; type-video params + our own allow-list post-filter on search; drop upnext/suggest beyond playlist; autoplay OFF; keep playback anonymous on kids profiles (matches SmartTube child-mode /player state); client-side blocked/allow channel filtering. Profile flag authority = ours `Models.kt Profile.kids` (:275,:343).

## 3. ADDITIONS (ordered value÷risk) — endpoints for p19+

File layout: new `core/TubeAccount.kt` (writes), extend `core/YouTubeTubePlugin.kt` (home/continuation/channel tabs), `core/TubeLibrary.kt` (merge server state), `core/TubeRows.kt` (band order). `postJson(endpoint, body, client, token)` at `ours YouTubeTubePlugin.kt:421-445` already supports bearer — reuse verbatim.

- **Subscribe**: `POST /youtubei/v1/subscription/{subscribe,unsubscribe}`, body `"channelIds":["UC…"],"params":"<notify>","racyCheckOk":true,"contentCheckOk":true`; empty-field trick `"nop":"false"` (`ActionsApiHelper.java:10`). Bearer required; HTTP 200 = success. Cards often lack channelId → fetch `/next` metadata first (`VideoMenuPresenter.java:958-967`).
- **Playlists**: list options via `/playlist/get_add_to_playlist` → walk `contents[0].addToPlaylistRenderer.playlists[*].playlistAddToOptionRenderer{playlistId,title,containsSelectedVideos}` (`PlaylistsResult.java:8`). Add/remove via `/browse/edit_playlist` with `"playlistId":"WL","actions":[{"action":"ACTION_ADD_VIDEO","addedVideoId":…}]`. Built-ins VLLL/VLFL/VLWL; create/delete use WEB envelope; delete guard len<5 built-in.
- **Home mood board**: browseId `"default"` + `tvAppInfo` + **visitorData** (personalization rides on it; inject for browse/search/next or header `X-Goog-Visitor-Id`; seed scraped from `GET youtube.com/tv` `visitorInfoLive` cookie — ours TubeAuth already fetches that page). Response walk: `twoColumnBrowseResultsRenderer.tabs[].tabRenderer.content.sectionListRenderer.contents[]` shelves/richItem/itemSection + per-shelf continuation tokens.
- **Category/library retest**: our keyless probe got HTTP 400 for `FE…` ids (`YouTubeTubePlugin.kt:756-763`) — SmartTube succeeds because of the **TV envelope** (`tvAppInfo`, `USER_AGENT_TV` = Fire TV UA, `Referer: https://www.youtube.com/tv`). Retest every FE id with that envelope before keeping search fallbacks.
- **Channel tabs**: params table above; tab reorder pushes Shorts down (`BrowseService2.kt:353-403`).
- **Feedback/block**: `/feedback` w/ card feedbackTokens; local per-profile blocked-channel table.

## 4. Ads — SmartTube strips NOTHING
Greps for adPlacements/adBreakDates/adTagUrl/CUE-OUT across all three repos: zero app hits. Ads never appear because: (1) TV/Cobalt client+UA discipline (`DefaultHeaders.kt:47-53,70,82`; `VideoInfoService.java:24-26`), (2) embed-only inline no-ad flag (`QueryBuilder.kt:303`), (3) manifests built locally from formats/adaptiveFormats — never YouTube's ad-tagged player manifest. What users perceive as ad-blocking is **SponsorBlock** (on by default) + DeArrow.

**One patch point for playback:** keep our `/player` formats path (`YouTubeTubePlugin.kt:180-221`) but adopt SmartTube's TV-envelope discipline (§4) so answers come ad-free upstream; add single `skipRangesFor(videoId)` consulted once at MediaSource construction for SponsorBlock-style segments later.

## 5. Notes / risks
- Retest every `FE…` browseId with the full TV envelope (`tvAppInfo`, Fire-TV UA, Referer youtube.com/tv) before declaring it dead — our keyless 400s were envelope failures.
- Add `visitorData` to browse/search/next or mood-board rows stay generic; seed from youtube.com/tv fetch TubeAuth already performs.
- Keep ONE client-version table (like `Constants.kt`) instead of split constants in `YouTubeTubePlugin.kt:71-87` / `YtNext.kt:47-48`.
- Mutations need `key=$INNERTUBE_KEY` + bearer (WEB key `AIzaSy…qcW8` shared).
- No PII collected beyond OAuth tokens.

## 6. Owner decisions on this feature, recorded 2026-11-20 (binding, not suggestions)

1. **Keyless only. No Google sign-in, ever, in ScenixTube.** The OAuth / pairing-code / bearer path is
   rejected outright: *"we already decided to not to use this flow/logic. we will only use SmartTube way."*
   So nothing may be gated on an account, no screen may ask the household to sign in, and quality has to be
   won inside the anonymous world: the television client envelope, alternate keyless Innertube clients,
   better self-contained copies, or a proof-of-origin token minted without an account. Anything in §3 that
   assumed a bearer (subscribe/unsubscribe, watch-later/liked writes, cloud watch-position sync, personalised
   mood board) is re-scoped to work keyless or dropped — it is not "blocked waiting for the owner".
2. **Ads are never visible and there is never a Skip affordance**: *"ADs will never be visible or play. they
   always blocked by default."* Blocking happens upstream, by asking as a television client; `TubeAds` counts
   what Google sent and logs if a break ever slips back in. The player path stays YouTube's own.
3. **Kids content is gated by the profile's age *and* content type** — *"based on kids age & content type"* —
   through `TubeProfile` bands (preschool <7, child <13, teen <18, adult) applied to browse, search, up-next
   and autoplay together, never through the theme pack.
4. Every build must ship with named device evidence (log lines + screenshots). Twice the owner reported
   "I don't see your new changes" while the code said otherwise; a claim without a quoted log line does not
   count as done here.

### 6.1 What is measured about the anonymous ceiling (do not re-derive this)

On this household's network, keyless, at 2026-11-20:

| Client | `/player` answer | Self-contained copy | Adaptive picture leg | Separate audio leg |
|---|---|---|---|---|
| ANDROID 20.10.38 | OK | itag 18 (360p) only | served at any offset, any window (1 MiB at offset 1 MiB → 206; `0-8388607`, `0-33554431` → 206) | **only inside its first megabyte**: `0-524287`, `0-1048575`, `524288-1048575` → 206; every window starting ≥ 1 MiB → 403 |
| IOS 20.10.4 | OK | itag 18 | unrestricted | same fence (verified on itag 140) |
| WEB / MWEB | UNPLAYABLE | — | — | — |
| TVHTML5 7.20250901.00.00 | LOGIN_REQUIRED for the tested id | — | — | — |

Verified on two clips (sound251 22,980,238 B against pic315 2160p60 2,054,423,370 B; sound251 3,612,593 B
against pic313 2160p 434,411,646 B) and under three user agents; the same signed address answers differently
per agent, so legs must be fetched with the agent that signed them (`core.FIRE_TV_USER_AGENT`). Consequence
implemented in `TubeCopyRank.audioSustained`: a pair whose declared soundtrack cannot be fetched in full is
treated as silent, so the copy carrying its own sound leads instead of stalling ~50 s in. Short clips
(soundtrack ≤ ~1 MiB of Opus) therefore play 1440p/2160p anonymously; long ones currently fall to 360p.
The open question that actually matters: can a television client mint the `attestation`/proof-of-origin token
the ANDROID answer already names, without any account, and does replaying it lift the audio fence?

### 6.2 The open question above is now answered — keyless, no token route (measured 2026-11-20)

Probed keyless on this household's network with 37 `/youtubei/v1` POSTs and ~250 `googlevideo` GETs; every URL
verbatim in `requests.log`. Scripts and full notes: `/tmp/pot/` (`NOTES.md`, `step1..step13`).

**Verdict: a `pot` / `ptkn` token does not lift the sound-leg limit, and no keyless endpoint mints one.**
Two independent kills:

1. **Nothing to mint from.** `POST /youtubei/v1/{attestation/generate, attestation, get_pot, getPot, pot,
   player/attestation, botguard, get_attestation}` → 404 empty. `GET /api/tvclient/{get_,}attestation` →
   200 `text/html` (~935 KB SPA shell, not JSON). The ANDROID payload contains no `ptkn`/`tvclient` string at
   all; the only thing it names is `attestation.playerAttestationRenderer.challenge`, which is a **JavaScript
   challenge** — minting a real PoToken means executing Google's BotGuard locally (yt-dlp's `jsc`/bgutil-style
   provider attaches it as `pot` and has no HTTP mint endpoint either).
2. **The CDN ignores the token on these signed URLs anyway.** Same signed URL, same run, audio itag 251
   (`clen=5956710`), window `bytes=1048576-2097151`: control → 403; with `&pot=<challenge answer b>` → 403;
   `&ptkn=<same>` → 403; `&pot=<the spc minted inside that very player response>` → 403; challenge `hh` variant
   → 403; control again at the end of the run → 403 (so it is not expiry or luck). And the fence is not
   suspicious of junk: muxed itag 18 answers 206 with `&pot=AAAAgarbage` exactly as it does without it, and
   its last 4 KiB (`bytes=17489371-17493466`) serves 206 — unlimited, which is why 360p muxed is the floor
   this product plays today.

**The fence's real shape** (better model than "first megabyte", and it drives what a client may do):
each signed URL carries a **contiguous allowance starting at offset 0**, whose size depends on leg type,
client, clip and edge — adaptive audio ≈ 0.75–1 MiB (measured 206 at `0-262143`, `262144-524287`,
`524288-786431`, then 403 at `786432-1048575` in 256 KiB steps), a 1080p video-only leg ≈ 12–16 MiB (206
through `8388608-12582911`, 403 at `12582912-16777215`). It resets per fresh player ask. Refusal semantics to
code against: a window reaching past the allowance → **403 with empty body and no `Content-Range`**; a window
starting past the real length → **416 with `Content-Range: bytes */<clen>`**, which proves a full-length
resource and must not be read as truncation. Do **not** strip `spc`, `sig` or `lsig` when resuming: removing
any one of them turns a 206 into a 403. Choosing a different edge is not a lever (a URL signed for `rr4`
answers 400 on `rr5`).

**Client breadth, keyless, same day:** ANDROID 20.10.38 → muxed {18} only; IOS 20.10.4 → **no muxed leg at
all** and the audio leg is fenced the same way; ANDROID_VR 1.65.10 → muxed 18 but that leg **is** fenced
(>1 MiB → 403); TVHTML5 7.20260707.07.00 and TVHTML5_SIMPLY 1.0 → UNPLAYABLE, "The page needs to be
reloaded." (no `streamingData`); TVHTML5 `cver` 2.0 / 1.20250101.00.00 and ANDROID 17.3 → HTTP 404. Keep
pinning **ANDROID 20.10.38**: version 21.26.364 returns `adaptiveFormats` with **no `url` field** at all
(server-driven ABR via `serverAbrStreamingUrl`, which answers 200 with 31 bytes of
`application/vnd.yt-ump`) — a shape this player cannot fetch.

**Consequence for the product, stated plainly:** inside the owner's keyless-only rule (§6 decision 1), the
ceiling for long videos stays **muxed itag 18 (360p)**; short clips reach 1440p/2160p because their whole
soundtrack fits inside one allowance. The only unexplored lever is executing BotGuard locally to mint a real
PoToken, rated **low value** because junk `pot` values are accepted with zero effect on these ANDROID-signed
URLs. Account-based playback would lift it and is off the table by the owner's ruling. What remains open and
worth measuring: whether a *freshly signed* URL accepts a **deep** window (e.g. `bytes≈12 MiB+` on the second
URL) — if it does, HD long-form becomes possible by re-signing every ~10 MiB; if it 403s, the ceiling is
confirmed final for keyless.

**Follow-up measurements, same day — the ceiling is now closed, not merely observed.** Two questions, answered
keyless with 22 further `/player`+search POSTs (`/tmp/pot/logs/followup_requests.log`):

- **A re-signed URL does not slide the window forward.** Same clip `fJ9rUzIMcZQ`, same 1080p leg
  (`clen=88,705,604`), two independent player asks whose signatures differ: url#1 answered 206 for
  `0-4194303`, `4194304-8388607`, `8388608-12582911` and 403 at `12582912-16777215`; **url#2 asked cold at that
  deep offset also answered 403**, while its shallow control answered 206. The allowance is per leg, anchored
  at 0, and its size reproduces across asks. So "it resets on each fresh ask" means the counter resets — a new
  URL buys another copy of the *same first N bytes*, never the next N. Chunked HD by re-signing is therefore
  impossible, and the earlier wording is corrected here rather than left to be re-discovered.
- **There is no better muxed copy to rank towards.** Ten varied clips (music, a 2 h 44 m podcast, news, a kids
  rhyme, a trailer, a 1 h 01 m Tamil song, a Telugu song, a 30 m gaming VOD, a talk, a 49 m cartoon) through
  ANDROID 20.10.38: the union of muxed itags across all ten is **{18}** — 22/5/6/13/17/36/37 never appear
  keyless, so there is no 720p progressive tier to prefer and `TubeCopyRank` keeps 18 as the only self-contained
  candidate. And itag 18 has **no allowance at all**: its last megabyte served 206 on every clip, including the
  443 MB podcast (`bytes 442713728-443762303/443762304`). The audio fence held on 10/10 clips, Opus and AAC both.
- One caveat worth keeping honest: adaptive video-leg allowances are clip- and edge-dependent (8 MiB window 206
  on seven of the ten, 403 on three), so an adaptive attempt can serve a short HD pre-roll but is not a UX the
  product should size anything around.

Net position, stated once so nobody re-litigates it: inside the keyless-only rule, **long video plays at muxed
360p and that is currently the ceiling**; clips whose whole soundtrack fits one allowance play up to 2160p. The
only levers left are Google's own account/attestation path (ruled out by the owner) or executing BotGuard locally
to mint a real PoToken, which the junk-`pot` evidence rates as unlikely to move this fence.

### 6.3 The PoToken experiment is closed — a real BotGuard token does NOT move the fence (measured 2026-11-21)

The owner chose this experiment ("Try the BotGuard PoToken experiment") and it was executed to a definitive
negative, with a genuinely minted token rather than a guess. Full write-up lives in `/tmp/pot/NOTES.md` under
"REAL PoToken"; raw request/response pairs in `/tmp/pot/logs/potreal_requests.log`.

**What was done.** The complete BotGuard challenge path was executed locally, keyless:
`/youtubei/v1/att/get` → `bgChallenge` → `GET https://www.google.com/js/th/<hash>.js` (the BotGuard VM) →
`POST https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/GenerateIT` → an integrity token with
`ttl 43200s`. That token was then used to derive a PoToken the way the VM intends.

**The verdict — paired measurements, not one-offs:**

- Audio itag 251, window `bytes=1048576-2097151` (just past the ~1 MiB allowance): control → **403**; with
  the real PoToken in `pot=` → **403**; with the real token in `ptkn=` → **403**. Shallow control
  `bytes=0-4095` → 206 with and without the token.
- Video itag 137, deep windows: same shape — 403 with the real token, 206 only inside the allowance.
- Falsification probes: `&pot=AAAA`, the real token corrupted mid-string, and junk `ptkn` all returned
  **byte-identical 206** bodies on a covered window. The server does not validate `pot`/`ptkn` on these
  ANDROID-signed URLs at all — so even a perfect token cannot change what the fence serves.

**Why this closes it.** A token that is ignored cannot lift the byte allowance. Deep HD on WEB/TVHTML5/MWEB
clients would need SABR streaming or an authenticated session context, not a PoToken. Keyless long-form
stays at muxed 360p (itag 18); the ceiling in §6.2 stands.

**Bonus finding worth keeping.** The *challenge half* of BotGuard is freely reachable keyless — no Play
Integrity, no SafetyNet, no registered ANDROID client id required (ANDROID/IOS are not in WEBPO_CLIENTS).
If a future server-side component ever needs to mint attestation material, that ladder works without an
account. It simply has no effect on these URLs' byte fence.
