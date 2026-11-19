# Immich DEMO server (temporary, LAN) — for Scenix TV Immich Gallery + Screensaver

> **Status: RUNNING** (brought up 2026-11-19 ~05:41–06:35 IST). This is a *throwaway* demo box.
> The production/reference server `http://<hub-lan-ip>:2283` (Immich **3.4.1**) was **not touched**.
> Everything lives under `~/immich-demo/` on the demo box so teardown = one directory + one compose project.
> See [IMMICH-GALLERY-SCREENSAVER.md](IMMICH-GALLERY-SCREENSAVER.md) for the app-side feature; this file is only about the demo backend.

## 1. Connect / credentials

| Item | Value |
|---|---|
| Base URL (LAN) | `http://<demo-box-lan-ip>:2283` |
| API base | `http://<demo-box-lan-ip>:2283/api` |
| Web UI | `http://<demo-box-lan-ip>:2283/` → HTTP 200, 9816 bytes |
| Immich version | **v3.4.1** (`{"major":3,"minor":4,"patch":1,"prerelease":null,"featureLevel":2}`) — **identical to `.24`** |
| Login e-mail | `scenix-demo@scenix.local` |
| Login password | `scenixdemo123` |
| User id | `ca71a589-290b-4760-abe9-78acb40486f6` (`isAdmin: true`) |
| **API key** (`x-api-key`) | (seeded at demo setup — value held out of the repo; the box is a throwaway) |
| API key id / name | `72cc82b8-…` created at seed time; key record `permissions: ["all"]` |
| SSH (box admin) | `ssh <box-user>@<demo-box-lan-ip>` — owner-held credentials, not committed; the box is a throwaway |

Auth behaves as the client expects: routes under `/api/albums*`, `/api/search/*`, `/api/assets/*` return
`401 {"message":"Authentication required"}` without a key and work with the `x-api-key` **header**
(never needed in the query string). `/api/server/version` and `/api/server/config` are public.

## 2. Demo content (seeded)

Library totals (`GET /api/server/statistics`): **60 photos, 3 videos, usage 6 242 502 bytes** (originals only; `~/immich-demo/library` on disk = 14 MB incl. thumbnails).

| Album | id | assets | contents |
|---|---|---|---|
| `Goa 2024` | `6999c65e-e44e-43b0-b9a5-c591bf9ef015` | **43** | 40 picsum JPEGs (800×600, ~40 KB each) + 3 MP4s, dated 2024-01-15 → 2024-02-11 |
| `Family` | `f58460d5-d9f3-4c96-9dd3-807f22cba759` | **20** | picsum JPEGs 700×700, dated 2023-04-01 → 2023-04-20 |

Sample asset ids (for manual poking):

* image: `352e8d68-c8b9-47d7-850a-558776659d8e` → `goa_004.jpg`, 13 692-byte original, `fileCreatedAt 2024-01-15T06:00:00Z`
* video (ffmpeg-generated clip, audio included, 640×360, 8 s): `840681d3-ee43-48ba-9fbd-beeb5f47fa1b` → `goa_clip_demo.mp4` (828 687 B)
* videos (downloaded): `0e7c7a5a-f3d1-464c-a98d-8560458c3ca9` → `v3.mp4` (Big Buck Bunny 360p, 991 017 B),
  `a0875020-28e0-4167-a2e4-1aa4556408d8` → `v2.mp4` (`flower.mp4`, 1 128 375 B)

Seed script: [`scripts/immich-demo-seed.sh`](../scripts/immich-demo-seed.sh) (also copied to
`~/immich-demo/scripts/immich-demo-seed.sh` on the box). Full seed output incl. every uploaded asset id:
`~/immich-demo/seed-result.json`. Media sources kept in `~/immich-demo/media/` (6.2 MB) so a re-seed needs no re-download.

Media provenance: images `https://picsum.photos/seed/<name>/<w>/<h>`; videos from
`interactive-examples.mdn.mozilla.net` + `test-videos.co.uk` + one generated inside the server container
(`docker exec scenix_immich_server ffmpeg -f lavfi -i testsrc2 … /tmp/demo-clip.mp4`).
Several "small mp4" hosts (w3schools, googleapis gtv-videos-bucket, sample-videos 240p) returned ~400-byte
blocks — that is why one clip is ffmpeg-generated instead.

## 3. Live measured contract (demo box, 2026-11-19 06:2x–06:4x IST, LAN curl from the Mac)

All timings are LAN round-trip from the workstation; sizes are exact `curl %{size_download}`.

| Route | Auth | Status | Bytes | Body (truncated) |
|---|---|---|---|---|
| `GET /api/server/version` | none | 200 | 66 | `{"major":3,"minor":4,"patch":1,"prerelease":null,"featureLevel":2}` |
| `GET /api/server/config` | none **or** key | 200 | **377** | `{"loginPageMessage":"","trashDays":30,"userDeleteDelay":7,"oauthButtonText":"Login with OAuth","oauthAccountManagementUrl":"","isInitialized":true,"isOnboarded":false,"externalDomain":"","publicUsers":true,"mapDarkStyleUrl":"…dark.json","mapLightStyleUrl":"…light.json","maintenanceMode":false,"minFaces":3}` |
| `GET /api/albums` | none | 401 | 37 | `{"message":"Authentication required"}` |
| `GET /api/albums` | key | 200 | 1442 | **bare JSON array**, no envelope — order was `[Family, Goa 2024]` (newest `createdAt` first, *not* alphabetical) |
| `GET /api/albums/{id}` | key | 200 | 725 | single `AlbumResponseDto` |
| `GET /api/albums/{id}/assets` | key | **404** | 80 | `{"message":"Cannot GET /api/albums/6999c65e-…/assets"}` → confirms the client: this route does not exist |
| `POST /api/search/metadata` | key | 200 | 2688 (size=3) | envelope, see §3.1 |
| `POST /api/search/random` | key | 200 | 3371 (size=4) | **bare array** of `AssetResponseDto` |
| `GET /api/assets/{id}/thumbnail?size=thumbnail` | key | 200 | 2538 | `content-type: image/webp` |
| `…?size=preview` | key | 200 | 16744 | `image/jpeg` |
| `…?size=fullsize` | key | **302** | 31 | `Location: original?` (relative, empty query) |
| `…?size=original` | key | **302** | 31 | `Location: original?` |
| `GET /api/assets/{id}/original` | key | 200 | 13692 (jpg) / 828687 (mp4) | raw bytes |
| `GET /api/assets/{vid}/video/stream/main.m3u8` | key | 200 | 403 | HLS master playlist (needs a config change, see §3.3) |
| `GET …/video/stream/{sessionId}/2/playlist.m3u8` | key | 200 | 279 | VOD media playlist, `#EXT-X-MAP:URI="init.mp4"`, 4×`#EXTINF:2.0` `seg_N.m4s`, `#EXT-X-ENDLIST` |
| `GET …/video/stream/{sessionId}/2/seg_0.m4s` | key | 200 | 433008 | `video/mp4` |
| `GET /api/assets/{vid}/video/playback` | key | 200 | — | streams the **original** mp4 directly (no transcode needed fallback) |
| `GET /api/server/about` | key | 200 | ~500 | `{"version":"v3.4.1","build":"43077925393","licensed":false,…}` |
| `GET /api/server/statistics` | key | 200 | ~330 | `{"photos":60,"videos":3,"usage":6242502,…}` |

Album object shape (`GET /api/albums[0]`, verbatim keys):
`albumName, description, albumThumbnailAssetId, createdAt, updatedAt, id, albumUsers[{user{…},role}], shared, hasSharedLink, startDate, endDate, assetCount, isActivityEnabled, order, lastModifiedAssetTimestamp`.

### 3.1 `POST /api/search/metadata` — the important differences vs spec-derived guesses

Live request (recommended shape on 3.4.1):

```json
{"filter": {"albumIds": {"any": ["6999c65e-e44e-43b0-b9a5-c591bf9ef015"]}}, "size": 3}
```

Live response (2688 bytes, keys only + one item):

```json
{"albums":{"total":0,"count":0,"items":[],"facets":[]},
 "assets":{"count":3,"total":3,"nextPage":null,"nextCursor":"eyJvZmZzZXQiOjN9","facets":[],
   "items":[{"id":"0e7c7a5a-…","createdAt":"2026-11-19T00:48:50.565Z","ownerId":"ca71a589-…",
     "libraryId":null,"type":"VIDEO","originalPath":"/data/upload/<user>/13/93/…mp4",
     "originalFileName":"v3.mp4","originalMimeType":"video/mp4","thumbhash":"FekJLIJ4dYbAeHdql3hYoHxgbA==",
     "fileCreatedAt":"2024-02-11T11:33:20.000Z","fileModifiedAt":"…","localDateTime":"…",
     "updatedAt":"…","isFavorite":false,"isArchived":false,"isTrashed":false,…}]}}
```

Measured facts the client must respect:

1. **`albumIds` as a top-level field is deprecated but still accepted** (our current client shape works).
   The modern shape is `filter.albumIds.any/all/none` (`SearchFilter`, added upstream in v3.2.0).
2. **You cannot mix the old top-level `albumIds` with `cursor`.** Measured 400:
   `{"message":"Validation failed","errors":[…, {"code":"custom","path":["albumIds"],"message":"Deprecated field albumIds cannot be combined with cursor"}]}`
   → paginating an album requires the `filter` DSL.
3. Pagination: `assets.nextCursor` is base64 of `{"offset":N}` (measured `eyJvZmZzZXQiOjN9`, `…OjZ9`).
   `nextPage` is **always null** now (deprecated). Walk to the end and stop when `nextCursor === null`:
   measured walk of Goa 2024 with `size:10` → 5 pages, **43 unique assets**, last `nextCursor: null`. ✔
4. **`assets.total` is NOT the grand total** — measured `total == count` for both the deprecated and the
   new query shape (3 for a page of 3 inside a 43-asset album). Any client logic that computes
   "pages = ceil(total/size)" will under-fetch. Use the cursor walk.
5. Item keys are exactly: `checksum, createdAt, duplicateId, duration, fileCreatedAt, fileModifiedAt,
   hasMetadata, height, id, isArchived, isEdited, isFavorite, isOffline, isTrashed, libraryId,
   livePhotoVideoId, localDateTime, originalFileName, originalMimeType, originalPath, ownerId, people,
   resized, thumbhash, type, updatedAt, visibility, width` (+ `exifInfo`/`owner` only from
   `GET /api/assets/{id}`, and `type` values are **UPPERCASE** `IMAGE|VIDEO|AUDIO|OTHER` — a lowercase
   `"type":"video"` filter value is rejected: `Invalid option: expected one of "IMAGE"|"VIDEO"|"AUDIO"|"OTHER"`).
6. `POST /api/search/random` returns a **bare array**, not the `{albums,assets}` envelope — asymmetric with metadata search (our client's assumption is right).

### 3.2 Thumbnail sizes / redirect

`fullsize` and `original` do **not** return bytes: they `302` to the relative path `original?`.
If the client uses a plain HTTP stack that does not follow redirects (or drops the `x-api-key` header on
redirect), those two sizes look like empty/failed fetches. `thumbnail` → webp, `preview` → jpeg.

### 3.3 Video HLS (`immich_screensaver_video` path) needed one config change

Out of the box the demo returned **400 `{"message":"Real-time transcoding is not enabled"}`** for
`/api/assets/{id}/video/stream/main.m3u8`, because in v3.4.1 `ffmpeg.realtime.enabled` defaults to `false`
and `ffmpeg.transcode = "required"` (our h264 640×360/360p clips need no re-encode, so no encoded variant exists).

Fix applied (persisted in the demo DB, survives restarts):

```bash
KEY=ibNUEP9DLwdddL3zY3qoJgGZp8uT4VM5uTvONKJiU
curl -sS -H "x-api-key: $KEY" http://<demo-box-lan-ip>:2283/api/system-config \
  | jq '.ffmpeg.realtime.enabled=true' > /tmp/newcfg.json
curl -sS -X PUT http://<demo-box-lan-ip>:2283/api/system-config -H "x-api-key: $KEY" \
  -H 'Content-Type: application/json' -d @/tmp/newcfg.json     # HTTP 200
```

Note: `PUT /api/system-config` requires the **whole** config object — a deep-partial body such as
`{"ffmpeg":{"realtime":{"enabled":true}}}` is rejected with validation errors for every missing top-level key.
After enabling: master playlist lists 2 variants (`hvc1.1.6.L90.B0,mp4a.40.2` and `avc1.64001e,mp4a.40.2`,
both 852×480) at `/api/assets/{id}/video/stream/<sessionId>/{1,2}/playlist.m3u8`.
The `{sessionId}` is **ephemeral per request** — never cache the child URLs; always re-read `main.m3u8`.

## 4. How it was built (for reproducibility, all under `~/immich-demo/`)

* Compose plugin: Ubuntu package **`docker-compose-v2` 2.40.3+ds1-0ubuntu1** via
  `sudo apt-get install -y docker-compose-v2` (arm64 fine; `docker compose` works). No static binary needed.
  Also ran `sudo usermod -aG docker nagraj` so docker works without sudo.
* Images pinned to the official v3.4.1 release assets (`docker-compose.yml` + `example.env` from
  `https://github.com/immich-app/immich/releases/download/v3.4.1/…`), ML container deliberately omitted
  (saves ~2–4 GB disk + model download; no contract route needs it):
  `ghcr.io/immich-app/immich-server:v3.4.1` (1.6 GB),
  `ghcr.io/immich-app/postgres:14-vectorchord0.4.3-pgvectors0.2.0@sha256:bcf63357…` (1 GB),
  `docker.io/valkey/valkey:9@sha256:418652cf…` (191 MB).
* Compose project **`scenix-immich-demo`**, containers `scenix_immich_server|_postgres|_redis`,
  port `0.0.0.0:2283->2283`. Postgres is **not** published on the host (host already owns `127.0.0.1:5432`).
  `ufw` is inactive. Media + DB are bind mounts (`library/`, `postgres/`) under `~/immich-demo/`.
* `restart: unless-stopped` → containers come back after a box reboot; they were healthy within ~2 min of `up -d`.

## 5. Teardown (do this only when told — demo must stay running today)

```bash
ssh <box-user>@<demo-box-lan-ip>       # owner-held credentials

# 1. stop + remove the whole compose project (containers, network, named volumes)
cd ~/immich-demo && docker compose down -v --remove-orphans

# 2. delete every file the demo created (compose, .env, library, postgres data, media, scripts, logs)
rm -rf ~/immich-demo

# 3. free the ~2.8 GB of images this demo pulled (safe: these three tags belong to the demo only)
docker image rm ghcr.io/immich-app/immich-server:v3.4.1 \
  'ghcr.io/immich-app/postgres:14-vectorchord0.4.3-pgvectors0.2.0@sha256:bcf63357191b76a916ae5eb93464d65c07511da41e3bf7a8416db519b40b1c23' \
  'docker.io/valkey/valkey:9@sha256:418652cfb58ef879d4978c33553735d7147016032d5aefaa14c828e611eb9dfd'

# 4. revert the two host-level changes this demo made
sudo apt-get remove -y docker-compose-v2          # the compose plugin installed for this demo
sudo gpasswd -d <box-user> docker                     # docker-group membership added for this demo
docker network prune -f                           # removes scenix-immich-demo_default if anything is left
```

Verification that nothing was left behind:

```bash
docker ps -a --format '{{.Names}}' | grep -i scenix || echo clean
docker volume ls | grep -i scenix || echo clean
docker network ls | grep -i scenix || echo clean
ls ~/immich-demo 2>&1                            # No such file or directory
df -h / | tail -1
```

Not part of this demo (leave alone): pre-existing `hasura/graphql-engine:v2.48.0` image and the
host process listening on `127.0.0.1:5432`. Nothing was installed on the TV or in the repo except this
doc + the seed script.

## 6. Known rough edges worth remembering

* Immich's *public* `GET /api/server/config` returns only 13 keys / 377 bytes even for an admin key;
  the real settings live at `GET /api/system-config` (3913 bytes). If the client reads e.g. transcoding or
  storage info from `/api/server/config`, it will find nothing there.
* Album list ordering is not stable-by-name (observed newest-first); sort client-side if the UI needs a fixed order.
* `POST /api/assets` upload on v3.4.1 is single-step multipart (`assetData`, `fileCreatedAt`, `fileModifiedAt`) —
  no `deviceAssetId`/`fileChecksum` fields; response is `{"id":…,"status":"created"}` (HTTP 201, ~46 ms for a 40 KB jpg).
* Creating a key: `POST /api/api-keys {"name":…,"permissions":["all"]}` → the usable secret is in **`.secret`**,
  not `.key` (the OpenAPI `ApiKeyCreateDto` requires ≥1 permission).
