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
