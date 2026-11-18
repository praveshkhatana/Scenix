# Immich on the television — Gallery and Screensaver

Written tonight (2026‑11‑19, 02:45–04:30 IST) against the household's own Immich server and the
living-room BRAVIA. Everything under **Measured** was run on this network tonight, not read from a
manual. Everything marked **spec-derived** comes from Immich's published OpenAPI document because no
API key exists for this server yet — see *Open items*.

The rule this whole design obeys: **Gallery ≠ Screensaver.** Two rooms, two configurations, two
scopes. And both are read-only: the television can look, never change.

---

## 1. Measured Immich contract

### 1.1 The server on this LAN

There **is** an Immich server on `192.168.0.0/24`:

```
$ arp -a | grep 192.168.0            → 42 live neighbours
$ nc -z 192.168.0.24 2283            → OPEN            (Immich's default port)
$ curl http://192.168.0.24:2283/api/server/version     → HTTP 200
{"major":3,"minor":4,"patch":1,"prerelease":null,"featureLevel":2}
$ curl -s http://192.168.0.24:2283/ | grep -io immich  → immich / Immich
$ curl -sI ... | grep Server                           → nginx/1.24.0 (Ubuntu)
$ https://192.168.0.24:2283/…                          → connection fails (HTTP 000): plain http only
$ curl -sk https://demo.immich.app/api/server/version  → same 3.4.1 build, for reference
```

So: **`http://192.168.0.24:2283`**, Immich **3.4.1**, API behind nginx, TLS not enabled on the LAN
port. The app already ships `android:usesCleartextTraffic="true"` (`app/src/main/AndroidManifest.xml`),
so a plain-http Immich is lawful today — worth saying out loud in Settings, because the API key then
crosses the LAN unencrypted.

### 1.2 Authentication — four ways, measured with a bogus value

Route existence was probed by watching whether the server answers **401 (route exists, auth failed)**
or **404 (`Cannot GET …`, route does not exist)**:

| Request | Answer | Reading |
|---|---|---|
| `GET /api/albums` (no credential) | 401 `{"message":"Authentication required"}` | route needs auth |
| `GET /api/albums` + header `x-api-key: bogus` | 401 `{"message":"Invalid API key"}` | **`x-api-key` header is the key** |
| `Authorization: Bearer bogus` on `/api/assets/x/thumbnail` | 401 `{"message":"Invalid API key"}` | bearer token accepted through the same gate |
| `?apiKey=bogus` (query) | 401 `{"message":"Invalid API key"}` | **the key is accepted in a URL — leak risk, below** |
| `?key=bogus` (query) | 401 `{"message":"Invalid share key"}` | different mechanism: an Immich **shared-link** token |
| `Cookie: session-token=bogus` | 401 `{"message":"Invalid share key"}` | cookie path exists too |
| `GET /api/server/version`, `GET /api/server/config` | **200 with no credential at all** | use these for reachability, never for content |

The published OpenAPI document agrees: security schemes are `api_key` (`in: header`, `name:
x-api-key`), `bearer` (JWT) and `cookie` (`immich_access_token`).

> **Leak warning, stated plainly.** Immich accepts the *account* API key as `?apiKey=` on image and
> video URLs — that is how its own web viewer paints pictures. This deployment answers through
> **nginx**, which writes full query strings into its access log, and a screensaver renderer is exactly
> the component that logs the URLs it fetches. A TV that puts the account key in a media URL therefore
> hands a whole-library credential to a log file. `ImmichClient` keeps the key in a header
> (`authHeaders`) and returns bare media URLs; only a **shared-link token** (`?key=`), which is scoped
> to one album and read-only by construction, may ride in the URL. That distinction is the reason
> `mediaNeedsHeader()` exists.

### 1.3 Album (folder) listing

```
GET /api/albums                          → 401 unauthenticated; needs x-api-key
GET /api/albums?psl=…                    → the `psl` parameter does not exist any more
GET /api/albums/statistics               → 401 (used tonight as the cheap "does this key work" probe)
GET /api/albums/{id}                     → 401 (exists; accepts optional ?key=<share token>)
GET /api/albums/{id}/assets              → 404 Cannot GET   ← NOT a read route on v3
PUT/DELETE /api/albums/{id}/assets       → these are the mutations, which we never call
GET /api/albums/{id}/counts              → 404 (removed)
```

The OpenAPI document for 3.4.0-rc.0 confirms the shape: `GET /albums` answers a **bare array** of
`AlbumResponseDto` — no pagination envelope at all — and the album DTO carries `assetCount` but **no
`assets` array**. Sample, spec-derived:

```json
[ { "id": "6f1c…-uuid", "albumName": "Goa 2024", "assetCount": 412,
    "albumThumbnailAssetId": "b7d2…-uuid", "createdAt": "2024-06-11T09:12:33.110Z",
    "updatedAt": "2025-12-30T18:02:41.771Z", "startDate": "2024-03-02T08:40:00.000Z",
    "endDate": "2024-03-09T22:10:00.000Z", "shared": false, "hasSharedLink": false,
    "isActivityEnabled": true, "order": "desc", "albumUsers": [], "contributorCounts": [] } ]
```

**Consequence for the TV:** the Gallery scope is picked from this list; and because there is no server
pagination for albums, `ImmichClient.albums()` caps what it keeps (`ALBUM_CACHE_MAX = 400`) and mirrors
the list into `cacheDir/immich_albums.json` so a cold boot still paints yesterday's album wall.

### 1.4 Assets of one album — the v3 way

Album contents come from search, not from the album route:

```
POST /api/search/metadata          → 401 unauthenticated, 401 "Invalid API key" with a bogus key
POST /api/search/random            → 401 (exists) — server-picked sample, used by the Screensaver
GET  /api/search/metadata          → 404 (it is POST-only)
```

Request body tonight (`filter` is the v3.2+ structured form; the flat fields are marked *deprecated* in
the spec but 3.4.1 still reads them, so the client sends both and one request works either way):

```json
{ "size": 250, "withExif": false, "withPeople": false,
  "filter": { "albumIds": { "allOf": ["6f1c…-uuid"] },
              "type":     { "anyOf": ["IMAGE","VIDEO"] } },
  "orderBy": { "field": "fileCreatedAt", "direction": "ASC" },
  "albumIds": ["6f1c…-uuid"], "type": "ALL", "page": 1 }
```

Response envelope (`SearchAssetResponseDto`, required `count, facets, items, nextCursor, nextPage,
total`) — spec-derived:

```json
{ "albums": { "count": 0, "facets": [], "items": [], "total": 0 },
  "assets": { "count": 250, "total": 412, "facets": [],
              "items": [ { "id": "9a41…-uuid", "type": "IMAGE",
                           "originalFileName": "IMG_2041.jpg",
                           "fileCreatedAt": "2024-03-04T10:22:31.000Z",
                           "duration": 0, "width": 4032, "height": 3024,
                           "isFavorite": false, "visibility": "timeline",
                           "thumbhash": "AgYLBwbT8Q…", "livePhotoVideoId": null } ],
            "nextCursor": "eyJvZmZzZXQiOjI1MH0=", "nextPage": "2" } }
```

**Pagination, measured + spec:** v3 is **cursor-based** — the request carries `cursor`, the answer
carries `nextCursor` (and the legacy numeric `nextPage`); `size` defaults to **250**, maximum **1000**;
`page`/`albumIds`/`type` are deprecated but still honoured in 3.4.1. Older servers return
`{count, assets[], nextPage}`. `ImmichClient.albumAssets()` follows whichever of the two the server
actually hands back and stops after `MAX_PAGES = 8`.

### 1.5 Thumbnails, originals, video

```
GET /api/assets/{id}/thumbnail?size=thumbnail|preview|fullsize|original   → 401 (route exists)
GET /api/thumbnails/{id}?size=preview                                     → 404 (v1 route, gone here)
GET /api/preview/{id}                                                     → 404
GET /api/assets/{id}/original                                             → 401 (route exists)
GET /api/assets/{id}/video/stream/main.m3u8                               → 401 (HLS main playlist)
GET /api/assets/{id}/video/playback                                       → 401 (server-encoded variant info)
GET /api/download/asset-original/{id}                                     → 404 (v1 download routes gone)
```

The ladder `thumbnail | preview | fullsize | original` is taken from the spec's `size` enum for
`/assets/{id}/thumbnail`. Every one of these accepts `?key=<share token>`, and — the risk described in
§1.2 — also `?apiKey=<account key>`.

### 1.6 Read-only guarantee

What the TV calls, in total: `GET /api/server/version`, `GET /api/albums/statistics`,
`GET /api/albums`, `POST /api/search/metadata`, `POST /api/search/random`,
`GET /api/assets/{id}/{thumbnail|original|video/stream/main.m3u8}`. Nothing else. The client refuses
any other verb or any non-search POST inside `exchange()` (`Failure.READ_ONLY_REFUSED`), so delete,
trash, favourite, stack, tag and re-upload are not merely absent from the UI — they are unreachable
from this code path. `ImmichClient.refuseMutation()` exists so a future screen that tries one gets a
visible refusal instead of a quiet change to the family library.

---

## 2. Two features, two configurations

| | **Gallery** (browse) | **Screensaver** (unattended) |
|---|---|---|
| Who starts it | a person, with the remote | the television, after quiet time |
| Scope | albums ticked in Settings (`KEY_GALLERY_ALBUM_IDS`) | its own source: `off · gallery · albums · random · favorites` |
| May include video | thumbnails only in the grid; clip plays on demand from the photo view | optional (`KEY_SS_VIDEO`), muted by default |
| Where it lives | new activity, opened from a rail door | an idle overlay in Browse/Home, plus (phase 2) a `DreamService` |
| Credential | account key in a header, or a share token | same, but share token strongly preferred for media URLs |
| Writes anything? | no | no |

They deliberately do **not** share a scope key. Picking albums for the Gallery never widens what the
Screensaver may show, and turning the Screensaver on never opens the Gallery door.

---

## 3. Gallery — inside the existing console grammar

No new visual language. The Gallery is the app's existing rail-and-grid sentence spoken about photos:

* **Door.** One entry in `LeftRail.DOORS` (`app/src/main/java/com/scenix/tv/core/LeftRail.kt:228-245`):
  `Door("Photos", R.drawable.ic_rail_photos, "photos")`. It follows the rail's own law — *no dead row*:
  the door is drawn only when `ImmichConfig.galleryOpen`, exactly as Games and Live TV are drawn only
  when their add-on exists. `BrowseActivity.railGo()` gains one `"photos"` branch that starts
  `PhotosActivity`, mirroring how `"youtube"` and `"live"` are launched
  (`app/src/main/java/com/scenix/tv/BrowseActivity.kt:617-640`). Rail chrome, not a shelf, so theme
  packs keep their wall.
* **Album wall.** First screen is the app's normal card grid — same tile rhythm as `ShelfActivity`,
  same `Theme` tokens for radius/type, no new sizes. Card art = the album's own
  `albumThumbnailAssetId` at `size=thumbnail`; when an album has no cover, the tile keeps the existing
  gradient placeholder rather than inventing a photo icon. Title from `albumName`, count line from
  `assetCount`, date line from `startDate → endDate`.
* **Inside an album.** Photo grid of that album's assets, newest-first, using the same D-pad focus
  pill (`core/Focus.kt`) and the same recycling rule as the poster shelves: LIFO image queue, tag check
  before decode. Immich's own `thumbhash` is available later if we want an instant blurred placeholder
  instead of a gradient — not needed tonight.
* **Full-screen view.** LEFT/RIGHT steps between assets, UP/DOWN opens the existing action sheet
  grammar, but with only two actions: *Open full size* and *Play clip* (video assets). There is no
  Favourite, no Delete, no Share — the sheet must not offer what the household cannot do.
* **Art loading.** `BrowseImages.load()` today attaches no request headers
  (`app/src/main/java/com/scenix/tv/BrowseImages.kt:272`), so it cannot authenticate an `x-api-key`
  thumbnail. Two ways forward, and tomorrow picks one: (a) add an optional header map to
  `BrowseImages.load/fetch` — one small change, keeps the account key out of URLs; or (b) prefer
  shared-link tokens for photos, whose `?key=` URLs need no header at all. (b) is what the Screensaver
  wants anyway.
* **Cold start.** The page paints `ImmichClient.cachedAlbums()` immediately, then replaces it when the
  server answers. That is the same honesty rule the library rows follow: show what was true last, say
  when it went stale.

---

## 4. Screensaver — idle detection, measured on this TV

### 4.1 What the device actually does today

```
$ adb -s 192.168.0.45:5555 shell getprop ro.product.model          → BRAVIA VU1
$ adb … getprop ro.build.version.release                           → 11   (SDK 30)
$ adb … shell dumpsys media_lockdown                               → "Can't find service: media_lockdown"
                                                                   (no Kiosk/lockdown in play here)
$ adb … shell dumpsys dreams                                       → DREAM MANAGER present,
                                                                   mCurrentDreamName=null, getDozeComponent()=null
$ adb … shell pm list packages | grep -i dream                     → com.android.dreams.basic   (only)
$ adb … shell dumpsys package com.android.dreams.basic             → service .Colors, BIND_DREAM_SERVICE
$ adb … shell settings get secure screensaver_enabled              → 1      (system screensaver is ON)
$ adb … shell settings get secure screensaver_component            → null   (no household choice recorded)
$ adb … shell settings get global  screensaver_timeout             → null   (this build has no such key)
$ adb … shell settings get system  screen_off_timeout              → 7200000 (2 h)
$ adb … shell dumpsys power | grep mScreenOffTimeoutSetting        → mScreenOffTimeoutSetting=7200000
                                        and the same dump prints  Screen off timeout: 1800000 ms
```

Read together: the **Dream framework exists** on this BRAVIA (DreamManager answers, and the only dream
installed is AOSP's `com.android.dreams.basic/.Colors`), but **no dream component is selected**
(`screensaver_component=null`) and Scenix declares **no DreamService at all**. There is no
Sony/Google TV photo-screensaver package on this image. Screen-off is set to two hours, while the
power service reports its own effective value as 1 800 000 ms — i.e. Sony's firmware shortens it
regardless of the visible setting. `media_lockdown` does not exist on this device, so nothing is being
locked down by an MDM-style policy.

### 4.2 The two possible mechanisms, compared

| | **A. In-app idle slideshow** (Scenix owns the screen) | **B. Android `DreamService`** |
|---|---|---|
| Works today on this panel | yes — the app already runs an idle clock (`lastKeyAt`, 9 s hero rotation guard, `BrowseActivity.kt:178-190`) | framework present, but untested here; needs a manifest `<service>` + `BIND_DREAM_SERVICE` |
| Covers "nothing is running" | only while a Scenix activity is on top and awake | yes — it is what the system launches when the TV goes idle |
| Survives a person leaving the app / HDMI input | no | yes |
| Can be overridden by Sony's own screensaver | yes, and that is the risk: `screensaver_enabled=1` means the system may take the screen at its own timing | it *is* the system path — but with `screensaver_component=null` the household must pick Scenix once, in Android's own screensaver setting |
| Needs an install-time permission | none | `android.permission.BIND_DREAM_SERVICE` on the service only |
| Risk on this firmware | none measured | unmeasured: Sony images sometimes keep their own screensaver regardless of the component chosen |
| Cost tonight | almost none — `BrowseActivity` already keeps an idle clock (`lastKeyAt`, 9 s rule, `BrowseActivity.kt:178-190`) | new manifest `<service>`, `BIND_DREAM_SERVICE`, plus a live test we cannot finish before morning |

**Decision.** Ship **A first**: an in-app idle slideshow owned by Scenix, because every part of it is
already measurable and it needs no firmware cooperation. Its trigger reuses the same clock the hero
billboard uses, extended with the owner's delay (`immich_screensaver_idle_ms`, default 5 min) and
suppressed while anything is playing or a sheet is open. Any key or D-pad event ends it instantly.
Then **B as phase 2**, behind a Settings switch: declare

```xml
<service android:name=".ImmichDreamService"
         android:permission="android.permission.BIND_DREAM_SERVICE"
         android:exported="true">
    <intent-filter><action android:name="android.service.dreams.DreamService"/></intent-filter>
    <meta-data android:name="android.service.dream" android:resource="@xml/immich_dream_info"/>
</service>
```

and ask the household to pick *Scenix* once in Android's own screensaver setting — tonight's
`screensaver_component=null` proves nothing is selected yet, so this is a real instruction, not a
assumption. The Dream reuses `ImmichClient` verbatim; the only difference is that it must not touch
Prefs off the main thread and must stop when `onWakeUp()` fires. Sony's behaviour with a third-party
dream is unmeasured here, so B stays opt-in until tested on the panel.

### 4.3 Screensaver mechanics

* Source resolution, from `immich_screensaver_mode`:
  `gallery` → the Gallery albums; `albums` → its own ticked list; `random` →
  `POST /api/search/random {size}` with the album filter when one is set; `favorites` →
  `search/metadata` with `isFavorite.eq=true`. All bounded by `immich_screensaver_cap` (default 250).
* Order: shuffled by default (`KEY_SS_SHUFFLE`), otherwise chronological by `fileCreatedAt`.
* Frames are fetched at `immich_full_size` (`preview`, or `fullsize` when the owner wants a wall-filling
  slide) — never `original`, so a 12 MB phone RAW never stalls a slideshow.
* Video clips: only when `immich_screensaver_video` is on. Play them through the existing media3 path,
  **muted**, capped at ~30 s, and fall back to the poster thumbnail if preparation fails. Prefer
  `/api/assets/{id}/video/stream/main.m3u8` when the original is heavier than the panel can take.
* Idle trigger: any key, any focus move, any open sheet, any playing preview or full video resets the
  clock; the overlay fades in after `immich_screensaver_idle_ms` (default 5 min, floor 30 s), fades out
  on the next input, and never starts over the player or a game.

---

## 5. Settings rows the Settings owner needs to expose

All keys already exist in `ImmichClient.ImmichSettings` with readers/writers that never throw; nothing
in `Prefs.kt` needs changing. They live in the app's `scenix` preference file, so the hub's web control
centre can write the same names later without a new channel.

Suggested placement, matching the existing catalogue grammar
(`SettingPlace(label, category, group)` — Sources is category 2 and behind the household PIN):

| Row | Group | Control | Key(s) written |
|---|---|---|---|
| **Immich photos** | `Sources & add-ons` | sub-panel + chevron, like `Debrid` | — |
| ↳ Use Immich | | toggle | `immich_enabled` |
| ↳ Server address | | `TextEntryActivity` (`EXTRA_TITLE="Immich server"`, `EXTRA_HINT="http://192.168.0.24:2283"`) | `immich_base_url` |
| ↳ API key | | keypad entry, `EXTRA_PLAIN_TEXT=false`; print back only `••••` + length | `immich_api_key` |
| ↳ Share link (optional) | | text entry | `immich_share_key` |
| ↳ Test connection | | action; runs `ImmichClient.probe()`, prints `Immich 3.4.1 · key accepted` or one sentence from `Reply.message()` | reads `immich_server_version`, `immich_probe_state`, `immich_probe_at` |
| **Gallery albums** | `Sources & add-ons` | multi-select list drawn from `GET /api/albums` | `immich_gallery_album_ids`, `immich_gallery_album_names` |
| **Screensaver source** | `Play & display` (or the Immich panel) | choices: Off · Same albums as Gallery · Other albums · Random from library · Favourites | `immich_screensaver_mode` |
| ↳ Screensaver albums | | album picker, independent of the Gallery's | `immich_screensaver_album_ids/_names` |
| ↳ Play video clips | | toggle | `immich_screensaver_video` |
| ↳ Shuffle | | toggle | `immich_screensaver_shuffle` |
| ↳ Start after | | choices 2/5/10/30 min | `immich_screensaver_idle_ms` |
| ↳ How many photos to keep | | choices 50/250/500 | `immich_screensaver_cap` |
| ↳ Picture quality on screen | | thumbnail/preview/fullsize | `immich_thumb_size`, `immich_full_size` |
| ↳ System screensaver (phase 2) | | toggle + instruction; only meaningful once a `DreamService` is declared | (no key yet) |

Typing works today through `TextEntryActivity` (`app/src/main/java/com/scenix/tv/TextEntryActivity.kt`):
on-screen keypad and the paired phone both feed it, so an API key can be entered without a keyboard.
The value must never be echoed in a toast or log line — `ImmichClient.redact()` exists for exactly that.

---

## 6. Failure UX

One sentence per cause, from `Reply.message()`, printed where the person is standing rather than as a
toast:

* `NOT_CONFIGURED` — Gallery door not drawn at all; Settings row says "Immich is not set up on this
  television".
* `NO_ROUTE` — "Nothing is answering at that address. Check the Immich server URL." The empty Gallery
  keeps its last album wall (disk snapshot) and labels it *from last week*.
* `TIMEOUT` — "The Immich server took too long to answer", with one retry on the next D-pad press, not
  a background retry loop that hammers a sleeping NAS.
* `UNAUTHORIZED` — "Immich rejected the key. Re-enter it in Settings." Never silent, because a wrong
  key otherwise looks like an empty library.
* `NOT_FOUND` — the album was deleted or unshared: the tile stays, dimmed, with "This album is no
  longer on the Immich server", and Settings offers the picker again.
* `SERVER` / `PARSE` — "The Immich answer could not be read", plus a version line in Settings, so a
  server upgrade that moves the API shows up as a sentence instead of a blank grid.
* `READ_ONLY_REFUSED` — internal guard; if it ever reaches the screen something upstream wired a
  mutation by mistake, and that is a bug worth printing.

Cold boot rule: never show an empty gallery before the network has had one chance — paint the cached
albums first. Screensaver rule: if the source cannot be resolved, the slideshow simply does not start;
the television goes dark rather than showing an error card at 3 a.m. The reason is recorded for the
Settings row (`immich_probe_state`) so the owner can see it when they look.

---

## 7. Open items

1. **No API key exists for `192.168.0.24:2283` yet.** Everything in §1.3–§1.5 about *route shape* is
   measured; the payload bodies are spec-derived because every content call answers 401. Tonight's code
   was therefore written against routes confirmed live and shapes confirmed by Immich's own OpenAPI
   document (v3.4.0-rc.0, matching the server's 3.4.1). First task tomorrow: type a real key on the TV
   and re-run `probe()` + `albums()` against it.
2. Whether the household wants a **shared link** per album (read-only, scoped, URL-safe) instead of the
   account key. That choice decides whether `BrowseImages` needs a header-capable loader.
3. Plain http on the LAN means the key crosses the network unencrypted — worth one honest line in the
   Settings panel.
4. `DreamService` behaviour on this Sony image is unmeasured; phase 2 must be tested on the panel with
   `settings put secure screensaver_component com.scenix.tv/.ImmichDreamService`.
