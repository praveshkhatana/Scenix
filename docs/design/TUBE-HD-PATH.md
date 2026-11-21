# ScenixTube: the HD path (`360p se upper` — what it takes, and what we measured)

**Status:** research + design. No app code in this change.
**Date:** 2026-11-22 (probes run 00:05–01:10 IST).
**Question:** the owner says YouTube content never goes above 360p while SmartTube plays everything smoothly. Why, and what would it actually take to fix in Scenix?
**Content used:** `VJwoSfTOhyM` only (children's/family clip), plus its own poster/related data. Nothing else was fetched. No account, no sign-in, no device pairing (keyless only).

---

## 0. Headline finding (read this if you read nothing else)

**HD is reachable, but not for free, and not by any trick we can find in the signed URL.** Two independent gates stand between Scenix and 720p/1080p:

1. **A time window on every signed adaptive URL.** An ANDROID-client signed `googlevideo` adaptive URL serves only roughly the **first 60–76 s** of the timeline of *any* rung and then answers **403** for every range that would cross it. Mid-file starts are always 403. A muxed 360p (itag 18) URL is exempt: it serves the whole file **and** deep seeks.
2. **An attestation gate on SABR.** SABR (the streaming endpoint YouTube's own apps use, which has no byte offsets at all) **works keyless and really does hand us 1080p** — we pulled **45.9 MiB** of itag 137 in one session — but the server reports `STREAM_PROTECTION_STATUS = ATTESTATION_PENDING` (2) and stops serving at **exactly 60 s of timeline**, returning HTTP 200 with only the 1,470-byte init segment. That is the poToken gate.

We minted real poTokens locally (BotGuard via `bgutil`, keyless, in Node) but **could not make SABR accept one** in this pass, so `HD without poToken` is **impossible on this network today**, and `HD with poToken` is **plausible but still unproven**. The cheapest way to settle it is a half-day experiment (§5, option B), not a port.

The honest fallback we already have: **muxed itag 18 (360p) plays and seeks the whole file, indefinitely.** That is why the app is stuck at 360p — not a bug in the rung picker, but the only leg Google will serve to a keyless client in full.

---

## 1. What exists vs what is missing in `/private/tmp/SmartTube`

The copy is **not buildable** — both git submodules are empty — but the pieces that matter for HD split cleanly into "complete" and "absent".

### Present and complete: the SABR stack

| Piece | Path | State |
|---|---|---|
| SABR ExoPlayer module | `exoplayer-amzn-2.10.6/library/sabr/` | **68 Java files, ~708 KB, complete** |
| UMP codec | `.../sabr/parser/ump/UMPDecoder.java`, `UMPEncoder`, `UMPPart`, `UMPPartId` | present |
| Protobuf schemas | `.../sabr/src/main/proto/sabr/videostreaming/*.proto` | **21 protos** incl. `video_playback_abr_request`, `client_abr_state`, `streamer_context`, `media_header`, `next_request_policy`, `stream_protection_status`, `sabr_error`, `sabr_redirect`, `reload_player_response` |
| ABR request builder | `manifest/SabrManifest.java:293` `createVideoPlaybackAbrRequest()` | present |
| Streamer context + poToken wiring | `parser/SabrProcessor.java:757-770` (`po_token` = `StreamerContext` field 2), `:432-456` (status → `PoTokenStatus`) | present |
| Segment reconstruction | `parser/SabrProcessor.java`, `SabrStream.java`, `parser/parts/*` | present |
| Chunk source / MediaSource | `DefaultSabrChunkSource.java` (headers: `Content-Type: application/x-protobuf`, `Accept: application/vnd.yt-ump`), `SabrMediaSource.java`, `SabrMediaPeriod.java` | present |
| Format metadata | `parser/models/SabrFormatMetadata.java` (xtags + audioTrackId), `_dp`, `EventSampleStream` | present |
| Tests | `SabrManifestParserTest`, `SabrCdnSelectorTest`, `DefaultSabrChunkSourceTest` | present |

Also present: `ExoMediaSourceFactory.fromSabrFormatInfo()` (`common/.../exoplayer/ExoMediaSourceFactory.java:80`), `ExoPlayerController.openSabr()`, `PlaybackFragment.openSabr()` (`:949`), and a purpose-built error policy that treats poToken/backoff/reload as fatal (`common/.../exoplayer/errors/SabrDefaultLoadErrorHandlingPolicy.java`).

### Missing: the entire answer-fetching + poToken layer

| Piece | Would come from | State |
|---|---|---|
| `MediaItemFormatInfo`, `MediaFormat`, `MediaSubtitle` (the interface SABR parses) | `com.liskovsoft.mediaserviceinterfaces` (SharedModules) | **absent** — directory does not exist |
| `Helpers`, `Log`, `UrlQueryString`, `OkHttpManager`, `CronetManager` | `com.liskovsoft.sharedutils` (SharedModules) | **absent** |
| Player-response fetching, `MimeTypes` helpers, `ITagUtils`, `MediaFormatUtils`, `MediaFormatComparator` | `com.liskovsoft.youtubeapi` (SharedModules) | **absent** |
| `com.liskovsoft.mediaservicecore` (incl. whatever does the BotGuard/poToken work) | MediaServiceCore | **absent** (empty dir) |
| `DefaultHeaders.APP_USER_AGENT` | `com.liskovsoft.googlecommon` | **absent** |

`settings.gradle` wires nine modules; four of them (`sharedutils`, `mediaserviceinterfaces`, `youtubeapi`, `appupdatechecker2`) and MediaServiceCore's own modules are simply not on disk. **There is no poToken/BotGuard code anywhere in this copy** — a full-text grep over `common/`, `smarttubetv/`, `chatkit/`, `leanbackassistant/` for `poToken|po_token|botguard|bgutil|attestation` finds only the two *error-handling* files above, i.e. code that **reacts** to poToken failure, never code that **mints** a token.

### So: what would MediaServiceCore have to provide?

From reading `SabrManifestParser.java` (`parseSabrManifest`, `:80-100`; `createClientInfo`, `:719`) and `SabrProcessor.createStreamerContext()` (`:757`), `MediaItemFormatInfo` must supply exactly:

```
getServerAbrStreamingUrl()          // streamingData.serverAbrStreamingUrl  (we confirmed it IS returned keyless)
getVideoPlaybackUstreamerConfig()   // playerConfig.mediaCommonConfig.mediaUstreamerRequestConfig.videoPlaybackUstreamerConfig (confirmed present)
getPoToken()                        // <-- the one thing no keyless client gives you; must be MINTED
getVideoId(), getLengthSeconds(), isLive(), getStartSegmentNum(), getSegmentDurationUs()
getClientInfo() -> {clientName, clientVersion, osName, osVersion}
getVisitorCookie()                  // visitorData (subtitles use it)
getAdaptiveFormats() -> MediaFormat{itag, bitrate, width, height, fps, mime, codecs, xtags,
                                    audioTrackId, sourceUrl, init, index, segmentUrlList,
                                    globalSegmentList, targetDurationSec, lmt, isDrc, qualityLabel, language}
getSubtitles() -> MediaSubtitle{baseUrl, vssId, mimeType, codecs, language}
```

Everything on that list **except `getPoToken()`** is present in the ANDROID keyless player answer we measured (§2.1). That is the whole gap, in one line.

### Two porting problems the copy does not advertise

1. **The SABR library is fork-coupled.** `SabrManifestParser.java` imports `com.liskovsoft.mediaserviceinterfaces.data.MediaItemFormatInfo/MediaFormat/MediaSubtitle`, `com.liskovsoft.youtubeapi.formatbuilders.*` and `com.liskovsoft.sharedutils.helpers.Helpers`. `sabr/build.gradle` declares `implementation project(':mediaserviceinterfaces'|':sharedutils'|':youtubeapi')`. It is **not** droppable-in anywhere; the manifest parser must be rewritten against raw Innertube JSON.
2. **It targets ExoPlayer 2.10.6, not Media3.** Scenix is on `androidx.media3:media3-exoplayer:1.4.1` (`app/build.gradle:368-374`). `ChunkSource`, `ExtractorInput`, `DataSource.Factory`, `Format` and `MediaSource` all differ. The protos/UMP/ABR logic ports cleanly; the player adapter does not — it is a rewrite against media3.

---

## 2. Measured, raw. Every probe, every HTTP code.

All probes ran from this Mac, keyless, on the owner's network, against `VJwoSfTOhyM` (297.33 s, ANDROID `20.10.38` answer). Scripts left for reruns in **`/tmp/hdprobe/`** (`sabr.py`, `sabr_deep.py`, `sweep.py`, `deepwalk.py`, `capfind.py`, `prefix_cap.py`, `clean_range.py`, `time_model.py`, `wholefile.py`, `pot_probe.py`, `sabr_pot_vid.py`, `muxed_hunt.py`).

### 2.1 Client matrix (does the client even answer formats?)

| Client + version | HTTP | playabilityStatus | formats? | `serverAbrStreamingUrl`? |
|---|---|---|---|---|
| **ANDROID 20.10.38** | 200 | **OK** | **86 adaptive** (137/248/399=1080p, 136/247/398=720p, 135/244/397=480p, 134/243/396=360p, 139/140/249/251 audio) + muxed **itag 18** | **yes** |
| IOS 20.10.4 | 200 | OK | 14 adaptive, **0 muxed** | yes |
| WEB 2.20241101 (+visitorData) | 200 | UNPLAYABLE — *"The page needs to be reloaded."* | 0 | no |
| WEB + visitorData **+ poToken** | 200 | UNPLAYABLE (unchanged) | 0 | no |
| TVHTML5 7.20241101 | 200 | LOGIN_REQUIRED — *"Sign in to confirm you're not a bot"* | 0 | no |
| MWEB 2.20241101 | 200 | UNPLAYABLE | 0 | no |
| ANDROID_VR 1.62.27 | 200 | LOGIN_REQUIRED | 0 | no |
| ANDROID_CREATOR 24.45.100 | 200 | LOGIN_REQUIRED | 0 | no |
| TVANDROID | 404 | — | 0 | no |

Two corrections to the brief we were given: **IOS answers fine today** (it was 400 earlier), and the ANDROID URL **carries no `n` parameter** — confirmed by parsing query params (`n` absent; an earlier `'n=' in url` check was a false positive from `mn=`).

Useful extras the ANDROID answer carries, which nobody has used yet:

* `streamingData.serverAbrStreamingUrl` — signed SABR endpoint (`…&sabr=1&svpuc=1&rn=N`), no `pot=` param.
* `playerConfig.mediaCommonConfig.mediaUstreamerRequestConfig.videoPlaybackUstreamerConfig` — 6,588-char base64 URL-safe SABR config (the parser needs this and it is **right there**).
* `playerConfig.exoPlayerConfig` — YouTube's own ABR/buffer numbers.
* `attestation.playerAttestationRenderer.challenge` — `a=6&a2=1&b=…&c=…&e=VJwoSfTOhyM&c5a=1&c5b=yt_player_ias&hh=…`. **This is the BotGuard input.** It is served keyless.
* Muxed `formats[]` contains **only itag 18**. There is no keyless muxed 720p on any client we tried.

### 2.2 Signed adaptive URL: what a byte range buys (itag 137, 85,565,808 B = 81.60 MiB)

| Request | HTTP | Content-Range |
|---|---|---|
| `bytes=0-1048575` | **206** | `bytes 0-1048575/85565808` |
| `bytes=1048576-2097151` (1–2 MB) | **206** | `bytes 1048576-2097151/85565808` |
| `bytes=5242880-6291455` (5–6 MB) | **206** | `bytes 5242880-6291455/85565808` |
| `bytes=10485760-11534335` (10–11 MB) | **206** | `bytes 10485760-11534335/85565808` |
| `bytes=20971520-22020095` (**start at 20 MB**) | **403** | — |
| `bytes=41943040-42991615` (**start at 40 MB**) | **403** | — |
| `bytes=0-` (unbounded) | **302** → throttled stream | — |
| `bytes=0-12582911` (12 MB) | **206** | …/85565808 |
| `bytes=0-16777215` (16 MB) | **206** | …/85565808 |
| `bytes=0-20971519` (20 MiB, 1 byte under) | **206** | …/85565808 |
| `bytes=0-22020095` (21 MB) | **403** | — |
| `bytes=0-25165823` (24 MB) | **403** | — |
| `bytes=0-33554431` (32 MB) | **403** | — |
| `bytes=0-83886079` (whole file) | **403** | — |
| **fresh player answer, new URL**, `bytes=20971520-22020095` | **403** | — |
| fresh answer, `bytes=0-1048575` | **206** | — |

Other rungs, deep start `bytes=20971520-22020095`: itag **248** 403, **399** 403, **136** 403. Whole-file requests on adaptive legs: itag **135** (14.19 MB) 403/302, **134** (8.16 MB) 403, exact-EOF 302, **396** 403.

### 2.3 What the boundary actually is (not the byte count it looks like)

The 20 MiB coincidence in §2.2 is a red herring; the gate is **time**, and it differs slightly per rendition. Probed by converting a time offset to bytes with each rung's own average bitrate:

| Rung | bytes for 60 s | bytes for 70 s | bytes for 72–76 s | bytes for 80 s |
|---|---|---|---|---|
| itag 134 (8.16 MB file) | 1,729,602 → **206** | 2,017,869 → **403** | — | — |
| itag 135 (14.19 MB file) | — | — | 1,048,575 (21 s) → **206**; 7,438,669 (148 s) → **403** | — |
| itag 136 (26.09 MB file) | — | — | 6,631,607 (72 s) **206**; 6,815,818 (74 s) **206**; 7,000,029 (76 s) **206** | 7,368,452 → **403** |
| itag 137 (81.60 MB file) | — | — | 20,971,519 (72.9 s) **206**; 21,319,426 (74 s) **206**; 21,895,627 (76 s) **206** | 22,020,095 (76.5 s) → **403** |

So the allowance is **≈ first 60–77 s of the timeline per rung**, not a fixed byte budget: itag 134 is refused at 70 s even though that is only 2 MB, and itag 137 is granted at 76 s (21.9 MB). A viewer can therefore watch **~1 minute** of any HD rung and then hit 403 forever.

**Rate-limit caveat (matters for everyone probing this):** rapid unpaced range tests self-inflict 403/302. A burst of 8 successes was followed by four itags failing their *first* request, then a later small request succeeding again on the same answer. All boundary numbers above were re-taken one request per fresh player answer, ≥1.2 s apart, with the paced runs using 8–10 s gaps. Anyone measuring `403` on a deep range in under a second of a previous one is probably measuring the throttle, not the fence.

### 2.4 Muxed itag 18 (360p, 13,356,009 B) — the one leg Google serves in full

| Request | HTTP | Content-Range |
|---|---|---|
| `bytes=0-13356008` (whole file) | **206** | `bytes 0-13356008/13356009` |
| `bytes=5242880-6291455` (seek into middle) | **206** | `bytes 5242880-6291455/13356009` |
| `bytes=12582912-13356008` (tail) | **206** | `bytes 12582912-13356008/13356009` |

Whole file **and** seeking. This is the only reason the app plays YouTube at all.

### 2.5 SABR/UMP keyless — it works, and then it stops at 60 s

Request built by hand (no protobuf toolchain — varint-encoded `VideoPlaybackAbrRequest`, ~40 lines of Python; see `/tmp/hdprobe/sabr.py`), sent to `streamingData.serverAbrStreamingUrl + "&rn=N"` with `Content-Type: application/x-protobuf`, `Accept: application/vnd.yt-ump`.

**First response: HTTP 200, `application/vnd.yt-ump`, 2,643,638 bytes, 96 UMP parts**

```
part  51 (SELECTABLE_FORMATS)            8308 B
part  47 (PLAYBACK_START_POLICY)           52 B
part  58 (STREAM_PROTECTION_STATUS)         2 B   -> status = 2 (ATTESTATION_PENDING)
part  52 (REQUEST_IDENTIFIER)               8 B
part  42 (FORMAT_INITIALIZATION_METADATA)  90 B
part  35 (NEXT_REQUEST_POLICY)             30 B   -> target readaheads, max_time_since_last_request, playback_cookie
part  20 (MEDIA_HEADER)                    52 B   -> itag 137, start_range 0, is_init_seg 1, 1469 B
part  21 (MEDIA)                         1470 B
part  22 (MEDIA_END)
part  20                                  start_range 1469,   content_length 1,012,526
part  21 x31 ... MEDIA_END
part  20                                  start_range 1013995, content_length 1,620,520
part  21 x51 ... MEDIA_END
```

The payload is real fragmented MP4 (`00 00 00 1c 66 74 79 70 64 61 73 68` = `ftypdash`), and `MEDIA_HEADER.time_range` gives `{start_ticks, duration_ticks, timescale=30000}`, i.e. ~3.2 s segments — exactly what a player needs.

**Position sweep (single requests, itag 137):**

| `player_time_ms` | HTTP | media bytes | deepest `start_range` |
|---|---|---|---|
| 0 | 200 | 2,634,598 | 1,013,995 |
| 15,000 | 200 | 2,780,997 | 5,536,266 |
| 20,000 | 200 | 3,538,671 | 7,492,385 |
| 30,000 | 200 | 4,494,339 | 12,380,269 |
| 40,000 | 200 | 6,009,391 | 15,376,760 |
| 50,000 | 200 | 5,809,642 | 18,388,003 |
| 56,200 | 200 | 3,710,612 | **21,184,753** (~23.7 MB end) |
| **60,900** | 200 | **1,470 (init only)** | 0 |
| 90,000 (fresh session, first request) | 200 | 1,470 | 0 |
| 100,000 / 150,000 / 200,000 / 250,000 / 290,000 | 200 | 1,470 | 0 |

**Player-like chained walk** (5 s steps, echoing `NEXT_REQUEST_POLICY.playback_cookie` into `StreamerContext` field 3, `rn` incrementing — this is what a real player does):

```
t=0..55 s   : media flowing, 48,141,674 bytes fetched (45.91 MiB of itag 137)
t=55 s      : start_range 21,184,753  (the last segment that ever arrives)
t=60 s      : HTTP 200, 1,470 bytes, MEDIA_HEADER is_init_seg=1 only   <- hard stop
t=65/70 s   : same
```

Same cut for itag 136 (720p). **No 403, no SABR_ERROR part, no backoff** — the server just stops sending media and reports `ATTESTATION_PENDING`. That is the attestation window; SmartTube's own comment in `ErrorFixerController.java:66` says it out loud: *"Upon resume there's no 60 sec PoToken attestation window, so a resumed video fails instantly."*

### 2.6 poToken: minted fine, not accepted by SABR

Using the local keyless provider (`/tmp/pot/bgutil`, bgutil-ytdlp-pot-provider **2.0.2**, `bgutils-js`, BotGuard VM in Node, started with `deno run -A src/main.ts -p 4416`):

| Token | Binding | Length | Result |
|---|---|---|---|
| GVS token | visitorData `Cgt6VTdX…` | 712 chars | player answer OK; adaptive deep range **still 403** |
| Player token | `VJwoSfTOhyM` + the answer's real attestation challenge | 120 chars | SABR `STREAM_PROTECTION_STATUS` **stays 2**, still cuts at 60 s |
| Both | appended as `&pot=` / `&potc=1&pot=` on the adaptive URL | — | 20 MB start **still 403**; prefix 206 |

So: **token minting works keyless on this machine; making YouTube's SABR endpoint accept it is the unsolved step.** Caveats we can name: the provider logged *"Using challenge from the homepage (patched)"* for the player token, and our probe ignores `SABR_CONTEXT_SENDING_POLICY`/`SABR_CONTEXT_UPDATE` parts that `SabrProcessor` tracks (`createUnsentSabrContexts()`), any of which could be the difference. This is a **probe gap, not a proof** that tokens cannot work — SmartTube ships exactly this path.

### 2.7 Summary table of every option, raw outcome

| # | Option | Raw result | Verdict |
|---|---|---|---|
| A | ANDROID keyless answer, adaptive 1080p URL, prefix | **206** up to ~76 s equivalent | ~1 min of HD, then dead |
| B | same URL, deep start ≥20 MB | **403** (every itag, every fresh answer) | dead |
| C | same URL, unbounded | **302** → throttled | dead |
| D | refresh player answer, retry deep on new URL | **403** | dead (reproduced). New URL ≠ new allowance |
| E | WEB / MWEB / TVHTML5 / TVANDROID / VR / CREATOR | UNPLAYABLE / LOGIN_REQUIRED / 404 | dead |
| F | IOS | 200 OK, adaptive only, no muxed | same fence as A |
| G | muxed itag 18 | **206 whole + 206 deep seeks** | **works today (360p)** |
| H | SABR/UMP keyless, no poToken | **200 + real 1080p fMP4**, 45.9 MiB, then init-only at 60 s | works, capped |
| I | SABR + minted poToken in `StreamerContext.po_token` | **200, ATTESTATION_PENDING, 60 s cap unchanged** | unproven |
| J | poToken as URL param on adaptive URL | deep **403** | dead |
| K | keyless muxed 720p (itag 22) on any client | **no client returns it** | dead |

---

## 3. Options ranked by effort vs payoff

Effort in ideal engineering days for someone who knows this codebase; payoff is what the owner sees on the Sony at 1080p.

| Rank | Option | Effort | Payoff | Risk |
|---|---|---|---|---|
| **0** | Stop lying in the quality menu: keep itag 18 as default, label adaptive rungs with the real behaviour ("plays ~1 min then stalls") instead of "fits free allowance" | **0.5 d** | none in quality, removes a false promise | none — pure honesty fix |
| **B** | **Settle whether a SABR-accepted poToken is mintable keyless** (hub-side, Node, `bgutils-js`; 20–30 probe iterations, children's clip) | **0.5–1 d** | gate: go/no-go for everything below | cheap; answer is decisive either way |
| **A** | **Hub-side SABR fetcher + poToken minter, TV plays a plain HTTP stream** (`hub/core/tube-sabr.js` + `hub/core/tube-pot.js` + route); no media3 SABR port needed | **2–3 d** after B passes | **full 1080p**, native player, ads still stripped, works on every pack | hub must be present (standalone mode has no HD — must be stated, not hidden) |
| **C** | **TV-side SABR + poToken** for standalone parity: port UMP/ABR/segment assembly into Kotlin, host BotGuard in GeckoView (already a dependency, currently unused) | **5–9 d** | full HD with no hub | big; GeckoView BotGuard on a 2 GB TV is slow/fragile; media3 adapter is a rewrite |
| **D** | Port SmartTube's ExoPlayer2 SABR module into media3 instead of hand-porting | **4–7 d** | same as C | the library is fork-coupled (§1); media3 API mismatch; no poToken anyway |
| **E** | Play the clip in a GeckoView/WebView embed player | **1–2 d** | likely 1080p immediately | loses our player, chrome, ad-stripping story; D-pad control poor; not a product |
| **F** | More signed-URL tricks (client rotation, `n`/`pot` injecting, chunk stitching) | **0** (measured) | **none** | all dead in §2 |

Why **A** beats **C** even though it breaks standalone purity: the hard part is BotGuard + segment assembly, and both are *native* in Node on the hub (`bgutils-js` is a working library today — we ran it). Re-implementing that on a TV box buys nothing but risk. Standalone mode already accepts "the hub does the heavy lifting" for lots of features; HD gated on "hub present" is an honest, shippable line — as long as the quality menu says so.

---

## 4. Concrete implementation plan (option A, the one we recommend)

### 4.1 Protocol steps, in order

```
1. ANSWER (already have this)
   POST https://www.youtube.com/youtubei/v1/player?prettyPrint=false
   { context:{client:{clientName:"ANDROID", clientVersion:"20.10.38", hl, gl, visitorData}},
     videoId, contentCheckOk:true, racyCheckOk:false }
   keep:
     streamingData.serverAbrStreamingUrl                                   (SABR endpoint)
     playerConfig.mediaCommonConfig.mediaUstreamerRequestConfig
         .videoPlaybackUstreamerConfig                                     (base64url -> bytes)
     playerConfig.exoPlayerConfig                                         (YouTube's own ABR numbers)
     streamingData.adaptiveFormats[] -> the RUNG LIST (itag/height/fps/codecs/lmt/bitrate)
     attestation.playerAttestationRenderer.challenge                      (BotGuard input)
     responseContext.visitorData

2. poToken (BotGuard, no account)
   a. POST https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/Create
      body: [requestKey, interpreterHash]        // requestKey+hash parsed from the challenge
      headers: content-type: application/json+protobuf
               x-goog-api-key: <public web key>   x-user-agent: grpc-web-javascript/0.1
      -> challenge { messageId, interpreterJavascript, program, globalName, clientExperimentsStateBlob }
   b. run interpreterJavascript in a JS engine with a browser-ish shim (Node: jsdom; TV: GeckoView),
      feed `program`, capture the VM snapshot ("botguard response" bytes)
   c. POST .../Waa/GenerateIT  [requestKey, botguardResponse] -> integrityToken
   d. WebPoMinter(integrityToken).mintAsWebsafeString(contentBinding)
      contentBinding = videoId for a player/streaming token (visitorData for GVS tokens)
      -> poToken (base64url, ~120 chars for the video-bound kind)

3. SABR HANDSHAKE
   POST <serverAbrStreamingUrl>&rn=<N>          N increments per request
   headers: Content-Type: application/x-protobuf
            Accept: application/vnd.yt-ump
            (no Range:, no Accept-Encoding games)
   body: VideoPlaybackAbrRequest {
     client_abr_state {                        // field 1
       player_time_ms = <segment start>        // field 28
       sticky_resolution, last_manual_selected_resolution = <height>   // 21, 16
       bandwidth_estimate = <bitrate>          // 23
       playback_rate = 1.0                     // 35 (float)
       enabled_track_types_bitfield = 2 (VIDEO_ONLY) / 1 (AUDIO_ONLY)  // 40
       sabr_force_max_network_interruption_duration_ms = 0             // 68
     }
     selected_format_ids[]   {itag, last_modified}   // field 2  (empty on the init request)
     preferred_video_format_ids[] {itag,last_modified} // field 17
     preferred_audio_format_ids[] {itag,last_modified} // field 16
     video_playback_ustreamer_config = <bytes>          // field 5
     streamer_context {                                 // field 19
       client_info { hl=1, gl=2, client_name=16(ANDROID=3), client_version=17, os_name=18, os_version=19 }
       po_token        = <bytes>                        // field 2   <-- the whole ballgame
       playback_cookie = <from NEXT_REQUEST_POLICY>     // field 3
       sabr_contexts[] / unsent_sabr_contexts[]         // fields 5,6 (echo what SABR_CONTEXT_SENDING_POLICY asked)
     }
   }

4. UMP DECODE (UTF-8-style varint: 1 byte type, 1 byte size, then payload)
   20 MEDIA_HEADER   {itag, lmt, start_range, is_init_seg, sequence_number, content_length, time_range}
   21 MEDIA          payload
   22 MEDIA_END
   35 NEXT_REQUEST_POLICY {target readaheads, backoff, playback_cookie}   -> echo cookie next request
   58 STREAM_PROTECTION_STATUS {1=OK, 2=ATTESTATION_PENDING, 3=ATTESTATION_REQUIRED}
   42 FORMAT_INITIALIZATION_METADATA  (duration/segment count per itag)
   43 SABR_REDIRECT  -> follow the new URL; 44 SABR_ERROR -> surface; 46 RELOAD_PLAYER_RESPONSE -> redo step 1
   57/59 SABR_CONTEXT_UPDATE / SENDING_POLICY -> track + echo (we did NOT do this in the probe; could matter)

5. LOOP
   after each response: player_time_ms = time_range.start + time_range.duration (ticks/timescale)
                        rn += 1; carry playback_cookie; if STREAM_PROTECTION_STATUS != 1 for >3 answers
                        -> re-mint the poToken and restart at the current position
```

**Everything except step 2 was already proven end-to-end in Python today** — the hand-rolled varint encoder in `/tmp/hdprobe/sabr.py` is ~40 lines and produced a request the server accepted. **No protobuf codegen is required on either side.**

### 4.2 Files, by side

**Hub (recommended primary path)**

| File | New/changed | What |
|---|---|---|
| `hub/core/tube-sabr.js` | **new** (~450 lines) | UMP decode, ABR request encode, cookie/rn loop, segment ring buffer, `MEDIA_HEADER.time_range` → seek map |
| `hub/core/tube-pot.js` | **new** (~200 lines) | BotGuard bridge on `bgutils-js`: challenge → VM → integrity token → webpo mint; TTL/refresh cache keyed by `videoId` |
| `hub/core/tube-answer.js` | **new** (~150 lines) | the ANDROID keyless player call + the rung list + `videoPlaybackUstreamerConfig` extraction (mirrors what `YouTubeTubePlugin.kt` already does in Kotlin) |
| `hub/core/remux.js` | **changed** | assemble `init + moof/mdat…` into a seekable stream for an arbitrary start position (the existing remux already knows fMP4) |
| `hub/index.js` | **changed** | `/app/v1/tube/hd/:videoId?start=&quality=` → long-lived `video/mp4` response; `/app/v1/tube/ladder/:videoId` → honest rung list |
| `hub/test/tube-sabr.mjs` | **new** | UMP decode unit tests against the captured `/tmp/hdprobe/sabr_init_resp.bin` fixture (offline, no network) |

**App (TV) — thin, because the hub does the work**

| File | New/changed | What |
|---|---|---|
| `app/src/main/java/com/scenix/tv/core/YouTubeTubePlugin.kt` | changed | `qualityChoices()` learns the hub-HD rungs; when HD is unavailable (standalone/no token) it keeps today's honest 360p default. **Rung list still comes from `adaptiveFormats`** — same data, now with a real answer behind each rung |
| `app/src/main/java/com/scenix/tv/core/TubeHttpDataSource.kt` | changed | drop the "re-anchor every mid-file read at 0 and discard the prefix" hack **for HD sources only**; hub HD is a normal seekable stream. Keep it for the legacy itag 18 path until SABR lands |
| `app/src/main/java/com/scenix/tv/PlayerActivity.kt` | changed (owner: `pextras`/`player`) | tube branch points at the hub HD URL when the hub advertises it, else the current progressive URL. **Not mine to edit** — hand this line to the owning agent |
| `app/src/main/java/com/scenix/tv/core/TubeSabr.kt`, `TubePoToken.kt` | **new, only for standalone (option C)** | Kotlin port + GeckoView BotGuard host — do **not** build this until B passes and the owner accepts hub-gated HD |

**Standalone parity statement for the design-system/contracts:** "ScenixTube HD requires the household hub. Without a hub the tube plays its self-contained 360p copy. The quality menu must say which of the two it is looking at." That sentence is the difference between a feature and a broken promise.

### 4.3 Honest effort estimates

| Step | Estimate | Confidence |
|---|---|---|
| B: prove a SABR-accepted poToken keyless (probe only, no product code) | **0.5–1 d** | medium — our token was refused; could be binding, context echoes, or client |
| `tube-answer.js` + rung list (hub) | 0.5 d | high — the Kotlin version already exists to copy |
| `tube-sabr.js` UMP + ABR + loop | 1–1.5 d | high — protocol fully proven in the probe |
| `tube-pot.js` on `bgutils-js` | 0.5–1 d | medium — the library works; packaging it in the hub is the work |
| seekable stream out of segments (remux + range handling) | 1 d | medium — hardest part is the first segment after a seek |
| App-side switch + honesty in the menu | 0.5 d | high |
| **Option A total** | **3–5 d** | contingent on B |
| Option C (standalone TV-side, incl. GeckoView BotGuard + Kotlin UMP) | 5–9 d additional | low-medium |
| Option D (port SmartTube's ExoPlayer2 module to media3) | 4–7 d | low — and still needs poToken |

---

## 5. Recommendation

**Tonight (what to do in the next hour):**
1. **Make the menu honest.** Keep itag 18 as the guaranteed path; change every adaptive rung's label from "fits free allowance" to what was measured: *"1080p — plays about a minute, then Google stops serving it"*. `qualityChoices()`'s `FENCE_BYTES = 14 MiB` model is **wrong in shape** (it assumes a byte budget; the gate is a ~60–76 s window per rung) — fix the comment and the labels, not the numbers. 0.5 day at most, and it removes a promise we cannot keep.
2. **Rerun the one decisive probe** if anyone has spare cycles: `bgutil` mint → SABR, this time echoing `SABR_CONTEXT_SENDING_POLICY`/`SABR_CONTEXT_UPDATE` and re-minting after the first response. Scripts are in `/tmp/hdprobe/`; the whole loop takes two minutes to run.
3. Nothing else. Do not start an SABR port tonight.

**Next focused pass (one agent, one day, no app code):**
- Settle B. If a minted token flips `STREAM_PROTECTION_STATUS` from 2 to 1 and the 60 s wall moves, **that is the green light** and the rest is 3–4 days of hub work with no unknowns. If it does not flip after a day of honest attempts, **say so plainly** and the recommendation becomes: keep 360p, publish the "HD needs SmartTube's account-less attestation which we do not have" story in the parity doc, and revisit when/if a stable keyless token source exists.
- Do **not** port the SABR library speculatively. It costs 4–7 days, it is coupled to SmartTube's own interfaces, and it is worthless without the token.

**The blunt summary for the owner:** 360p is not a Scenix bug and no client-rotation trick will fix it. Google serves a keyless client the first minute of any HD stream — via the signed URL *or* via SABR — and 403s (or silently stops) after that. SmartTube gets past it with a proof-of-origin token it computes on the device from a BotGuard challenge; the code that computes it in SmartTube is exactly the empty submodule on this machine. We can mint such tokens on this Mac today; we have not yet made YouTube's streaming endpoint accept one from a TV. That is the single question standing between the owner and 1080p, and it is a one-day question, not a one-week one.

---

## Appendix: how to rerun any measurement

```
cd /tmp/hdprobe
python3 fetch_player.py      # ANDROID answer -> android_raw.json (formats, sabr url, ustreamer cfg, attestation)
python3 sabr.py              # first UMP request, part dump, media capture
python3 deepwalk.py          # 0..290 s position walk (shows the 60 s wall)
python3 sweep.py             # the ~76 s URL boundary, cookie chaining
python3 time_model.py        # time-vs-bytes boundary discriminator + itag 18 deep seek
python3 prefix_cap.py        # contiguous-prefix probing (PACE IT — see §2.3 caveat)
python3 pot_probe.py         # poToken -> player answer -> deep ranges
python3 sabr_pot_vid.py      # poToken -> SABR streamer_context
# provider: (cd /tmp/pot/bgutil/server && deno run -A src/main.ts -p 4416)
#           curl -s http://127.0.0.1:4416/ping
```

Fixture worth committing for offline tests: `/tmp/hdprobe/sabr_init_resp.bin` (2.64 MB, 96 UMP parts, real 1080p itag 137 fMP4) and `/tmp/hdprobe/android_raw.json` (86-format ANDROID answer incl. ustreamer config and attestation challenge). Both are keyless captures of a children's clip; they contain signed URLs that expire, so tests must never replay them against the network — decode them only.