# Standalone ↔ Hub parity — measured, and checked against how Stremio splits the same job

Owner's rule this file serves: *the TV in standalone mode must behave like the hub, because the hub exists so one
server-type sync covers the whole house and nobody has to re-maintain it on each TV — and so we do not need a
Stremio-style relay.* Method: read both backends end to end, plus the four measured facts from the household hub
(`<hub-lan-ip>:8788`) — hub meta answers **top level with 73 episodes**, LocalHub answers **`{"item":…}` with
`episodes: []`**, `/app/v1/caps` is `{"live":false,"games":false}` on **both**, and the TV's add-on list is all
`provenance:"manual"`. Line numbers point at the working tree as I read it — HEAD `3f5c831` plus the uncommitted
edits flagged IN FLIGHT in §5 (`LocalHub.kt`, `AddonClient.kt`, `HubDiscovery.kt`, `PairingScreen.kt`,
`hub/core/discovery.js`, …); other agents are moving that tree right now, so a number may drift by a few lines. Where a
rule changed between HEAD and the working tree, the row says which is which. I edited nothing but this file.

The adoption-lens companion — surface by surface, where this product can be *better* than Stremio for an ordinary
household and what the next small move is on each — is [BETTER-THAN-STREMIO.md](BETTER-THAN-STREMIO.md).

## 0. Executive summary

- The two backends already speak **one contract**: `hub/index.js:9-15` documents `/app/v1/*` as the product API, and
  `core/LocalHub.kt:16-40` states the mirror rule ("answers the same JSON a hub answers … the only thing the UI
  branches on is `capabilities`"). The identical `caps` answer is therefore **not** the bug.
- Real divergences cluster in **five places the client calls unconditionally**: series episodes (`meta`), the genre
  page (`/app/v1/genre`), an owner catalogue (`/app/v1/addon-catalog`), the live wall (`/app/v1/live/channels`), and
  the Community directory (`/app/v1/community-addon-directory`). Standalone answers **404 or empty** for four of them.
- Two divergences are **deliberate and documented in code** (trailer 404 with a reason, avatar proxy 503, no remux /
  track probing / local-file browser) — `LocalServer.kt:426-433`, `:463-465`, `LocalHub.kt:16-40`.
- One deliberate rule bites hardest and is **already being fixed in the working tree**: `AddonClient.kt` refuses any
  non-public add-on origin, so a TV could not mount the hub itself as an add-on (`AddonClient.kt:795-797`, refusal
  logged `:724`); the hub has had an opt-in switch since R9 (`hub/core/addons.js:399-403`,
  `docs/plans/2026-11-15-launch-readiness.md:106-112`) and the TV's narrow hub-authority exception is uncommitted
  (`AddonClient.kt:160-186, 710-734`).
- There is **no sync of any kind today**. The TV keeps `filesDir/scenix/{settings,profiles,library,progress,reaction,
  list,profile-prefs}.json` (`LocalHub.kt:56-63`); the hub keeps the same shapes in `hub/data/*.json`
  (`hub/core/store.js` header). Nothing moves between them; pairing only sets a base URL + token
  (`Prefs.kt:104-129`, `BrowseApi.kt:726-731`).
- Profile keys do not even line up: standalone seeds `id:"viewer"` (`LocalHub.kt:3211-3221`), the hub seed uses
  `1000…1003` (`hub/profiles.example.json`). Any export/import must carry an id map, not just files.
- Stremio's answer to the owner's question is **not** a relay either: every client owns its own add-on transport and
  state (Rust `stremio-core`), the local service only supervises streaming plumbing, and the "one store for the house"
  is a **hosted account datastore** plus a device-link code — see §1. Our honest equivalent is hub-as-authority with an
  explicit export/import on pairing (§4), not a new server.

## 1. How Stremio splits local-service work from client work

| Concern | Owner in Stremio | Exact surface |
|---|---|---|
| Add-on transport (manifest + every resource fetch) | the **client** library, not any server | resource names `meta/stream/catalog/subtitles` and `/manifest.json`: [constants.rs:11-18](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/constants.rs); URL built by replacing `/manifest.json` with `/{resource}/{type}/{id}[/{k=v&…}].json`: [http_transport.rs](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/addon_transport/http_transport/http_transport.rs) |
| Fan-out across all installed add-ons, aggregation, ranking | client | `AggrRequest::AllCatalogs` / `AllOfResource` over each `addon.transport_url`: [types/addon/request.rs](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/types/addon/request.rs); subtitles fetched as a resource, not from the service: [models/player.rs:122-130](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/models/player.rs) |
| Client state / cache of fetched resources | client model state (`ResourceLoadable`) | same files; page sizes `CATALOG_PAGE_SIZE=100`, watched threshold `WATCHED_THRESHOLD_COEF=0.7` in constants.rs |
| Library + progress | client store keyed by account `uid`, merged last-write-wins on `mtime` | `LibraryBucket{uid, items}`, `merge_items`: [types/library/library_bucket.rs](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/types/library/library_bucket.rs); explicit `SyncLibraryWithAPI` action: [runtime/msg/action.rs:35](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/runtime/msg/action.rs) |
| **The one store for the household** | a **hosted account API**, reached directly by each client | `datastoreMeta/datastoreGet/datastorePut` with `collection:"libraryItem"` and an `auth_key`; add-on set via `addonCollectionGet/Set`; device pairing via `link.stremio.com` `create`/`read`: [types/api/request.rs](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/types/api/request.rs), `LIBRARY_COLLECTION_NAME` in constants.rs |
| Local streaming service | **only** playback plumbing: torrent engine, cache, ffmpeg | `stremio-service` spawns `stremio-runtime …/server.js` with `FFMPEG_BIN`/`FFPROBE_BIN`, one child per instance: [src/server.rs](https://raw.githubusercontent.com/Stremio/stremio-service/master/src/server.rs); the client talks to it at `http://127.0.0.1:11470` (`STREAMING_SERVER_URL`, constants.rs) using `GET {base}/settings` (`{values, baseUrl}`), `POST {base}/settings`, `POST {base}/create`, `POST {base}/{infoHash}/create`: [models/streaming_server.rs:250-400](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/models/streaming_server.rs); engine layer itself: [enginefs README](https://raw.githubusercontent.com/Stremio/enginefs/master/README.md) |

Three consequences for us:

1. **There is no server-type catalogue relay in Stremio either.** A phone, a TV and a laptop each fetch
   `/catalog/…`, `/meta/…`, `/stream/…` from every add-on themselves. Nothing sits between them and Cinemeta.
2. What *is* centralised is **state** (library, watched, installed add-on collection) against an account endpoint, and
   what is *local* is bytes (torrent assembly, cache, transcode). That split — central facts, local plumbing — is the
   shape our "one sync for the house" should take.
3. The service contract is tiny and boring (`/settings`, `/create`), because everything decision-shaped lives in core.
   Our equivalent inversion is that the hub owns decisions *and* bytes; standalone must at least not lose decisions.

## 2. Our two implementations, capability by capability

Legend: **=** same shape/verdict · **≈** same idea, different shape or depth · **✚** hub-only · **−** standalone-only.
Hub column = `hub/index.js` unless noted; TV column = `core/LocalServer.kt` route + `core/LocalHub.kt` body.

| Capability | Hub | TV standalone | |
|---|---|---|---|
| `caps` (nav gate) | `{live,games}` only — `navCaps()` :437-447, route :6450 | `capsJson()` `LocalHub.kt:703-707`, route :65 | = identical by design; `live:false` = no M3U playlist set, `games:false` = no add-on declares games |
| Full capability map | `capabilities()` :363-399 incl. `audioMix`, `hubUpdate` | `manifestJson()` `LocalHub.kt:654-695` incl. `debrid`, **no** `audioMix`/`hubUpdate`; players `["http","hls","dash"]` vs hub's five (`torrent`,`gateway`) | ≈ two keys each way |
| `manifest` (product) | :6473 — rows, cards, rules, `compat.routes`, gateway status, `remux.warmingMs` | :62 → `LocalHub.kt:654` — no `compat.routes`, `id:"standalone"` | ≈ |
| Profiles + PIN unlock | :6693/:6708/:6723/:6824 (scrypt PIN, 429 on repeats :460-482) | :105/:94/:107/:119/:129, `profilesJson()` `:709-722`, `ensureProfiles()` `:3211` | = shapes match (`pinSet`/`locked`/`effectivePrefs`) |
| Home rails | :6841 (meta stripped out; comment :1253-1254 — `/home` was ~1.9 MB) | `homeJson()` `:1100`, route :138 | ≈ hub leaner by policy |
| Row (`See all`) | regex :6915 incl. owner-made **categories** (`categoryById`) | `rowJson()` `:1111`, `declaredRows()` — add-on catalogues + fixed `continue/justadded/movies/series` (+`live`,`local` when configured) | ≈ no owner categories on TV |
| Genre page | :7040 cache **and** live genre shelves, `{genre,items}` | **no route** → client `BrowseApi.kt:436` gets 404, shown as an error (`SectionActivity.kt:163-170`) | ✚ |
| Add-on catalogue page | :7081 `{addon,catalog,items}` | **no route** → `BrowseApi.kt:448`, error at `SectionActivity.kt:174` | ✚ |
| Search | :7012 — local library + every searchable catalogue, `{q,items}`, `rememberItems` warms the tile cache | `searchJson()` `:1114`; route :148 sends **both** `rows` and flattened `items` (comment "the same page reads either") | = superset |
| Meta (title page) | regex :7101; `budgetMs` 300-20000; `503 {warming,retryAfterMs}`; rule drop `403 droppedByRule`; **top-level item**, send :7207 | `metaJson()` `:1248-1307`; route :167-171 wraps `{"item":…}`; thin-series sibling join `:1281-1286` | ≈ wrapper is tolerated (`BrowseApi.kt:573`) |
| Meta episodes for a series | `hub/core/addons.js:2016-2017` reads Cinemeta's `videos` array → 73 for GoT | `episodesFromMeta()` `LocalHub.kt:2807+` read only `episodes`/`seasons` at HEAD → **0**; `videos` support uncommitted | ≈ (bug, §3) |
| Stream decision (`play`/`switch`) | :7822/:7863 — probe/ladder/rank, `code:'rules-removed-copies'`, `upstream-unavailable` | `playJson()` `:1309`, route :173; `collectSources()` `:2948`, `applyCaps()` `:3120` | ≈ same request keys (`identity`,`season`,`episode`,`exclude`,`codecs`) |
| Bytes for playback | `/app/v1/proxy` :7800, `/buffer` :7803, `/remux` :7810, `/ladder` :7812, `/hls` :7815 + gateway/torrent engine | `/app/v1/local/` :469 (Range), `/app/v1/torrent/` :471 (in-APK engine), `/app/v1/transcode/<url>` :473-489 (ffmpeg HEVC→H.264) | ≈ different families, both resolve through `BrowseApi.absolute()` `:559` |
| Embedded subtitle extraction | `/app/v1/subtitle` :7820 (remux) | **no route** | ✚ |
| Subtitle search | regex :7283 | `subsJson()` `:2363`, route :436-447 reads `lang` **and** `langs` with the profile fallback | = |
| Continue watching / progress | :7885 (+ dismiss :7938, reset :7949) keyed `{profile:{identity:{positionMs,watchedMs,updatedAt,dismissedAt}}}` (`hub/core/store.js` header) | routes :197/:203/:209, writers `LocalHub.kt:2390-2492` — same keys | = byte-compatible files |
| Library / list / reaction / seen | GET+POST :7959/:7963, :7975, :7991; `data/library.json` `{identity:addedAt}` | routes :215/:223/:229; `listJson()` `:2467`, library file `:60`, used `:3451-3505` | = |
| Live TV wall | `/app/v1/live/channels` :6941 (guide, facets, lineup prefs) | **no route**; `channelsJson()` `:760` only feeds the home row and `play`; client falls back to `live.channels` in settings (`LiveChannelsActivity.kt:54`) | ✚ |
| Games | `/app/v1/games` :6908 (`core/games.js`) | **no route** (and `games:false`) | ✚ |
| Add-on install by URL | POST :7560 → `core/addons.js add()` with `redirectPolicy:'same-origin'`, `provenance` | POST :323-337 (+`requireAdminSession`), seeds 4 community add-ons as manual `LocalHub.kt:122-135` | = (all `manual` on the TV is expected — no directory was ever installed from it) |
| Reviewed + Community directories | `addon-registry` GET :7338 / detail :7365 / setup-session :7376 / install :7397; `community-addon-directory` :7432/:7440/:7451/:7481; `source-setups` :7529/:7537 | `addon-registry` GET :315-319 answers `{reviewed:[], manualInstall:{available:true}}`; POST :320 → 404 "no such reviewed source"; **no** community directory, **no** source-setups → `AddonsActivity.kt:1277` shows an error row | ✚ deliberate for registry, accidental for the rest |
| Add-on control (shelf / discover / configure / enable / disable / delete) | :7584/:7587/:7594/:7569/:7691/:7701 | :343/:346/:357/:365/:392/:403/:411 — same keys, same refusal sentences; gate `scripts/check-addon-control-parity.mjs:1-16` | = proven by a parity gate |
| Avatars | characters :7624, character :7635, proxy :7642, warm :7649 | :451/:454/:463(503 "no avatar service on this TV")/:466 | ≈ deliberate |
| Trailer | regex :7231 | :426-433 404 `{error:'no trailer', reason:'this TV plays only the files it is given'}` | ≈ deliberate |
| Cache clear | :7657 | :419-423 (`clearAddonCache`) | = |
| Auth | `HUB_TOKEN`, Bearer/Basic, timing-safe `authorized()` :54-74; 401 + `WWW-Authenticate: Basic realm="Scenix"` ~:6352-6372 | loopback needs no token; settings PIN gate `requireAdminSession()` :493-500 + `settings/unlock` :249 / `lock` :263 | ≈ the TV has no cross-device identity |
| Phone remote | `/app/v1/remote/events\|state` etc. (`core/remote.js`) | register/events/send/state/close :70-92 (TV adds `register`/`close`) | ≈ |
| Self-update of the APK | `GET/POST /app/v1/hub/update?apk=1` :6461 | **no route** (`HubUpdate.kt` calls it on a hub) | ✚ |
| Hub mounted as an add-on | allowed with `ADDON_ALLOW_PRIVATE=1` (`hub/core/addons.js:399-403`) | refused at HEAD (`:795-797`, logged `:724`); hub-authority exception uncommitted (`:160-186, 710-734`) | ✚ → being fixed |
| Legacy community add-on surface (`/manifest.json`, `/catalog/`, `/meta/`, `/stream/`) | served for compatibility (:9-15, `addonManifest()` :1364-1393) | **not served** — only `/app/v1/*` + `/healthz` | ✚ a standalone TV cannot be used as someone else's add-on |

## 3. Deliberate or accidental — one verdict per divergence

| Divergence | Verdict | Evidence in code |
|---|---|---|
| `caps` identical `{live:false,games:false}` | **Deliberate** — caps is the nav gate, not the capability map | hub `navCaps()` :437-447; TV `capsJson()` `LocalHub.kt:703-707`; hub comment :363-366 "Each entry is a fact about this install … configuration lives with whatever backend owns the household" |
| No remux / track probing / local-file browser on the TV | **Deliberate, listed at the top of the file** | `LocalHub.kt:16-40`: the mirror "answers the same JSON a hub answers", and names what it does not do (no server-side remux/track probing, no live tuner, no trailer search); caps carry `remux:false, tracks:false, localFiles:false` `:655-695` |
| Trailer 404 instead of silence | **Deliberate** | `LocalServer.kt:426-433` "answered in the same words a hub uses" |
| Avatar proxy 503 | **Deliberate** | `LocalServer.kt:463-465` "a page that was going to ask falls back to drawing a face itself" |
| Empty reviewed registry | **Deliberate** | `LocalServer.kt:313-319` "Standalone owns no remotely reviewed catalogue. Keep the contract explicit so a TV never mistakes an empty directory for a failed request" |
| `{"item":…}` wrapper on meta | **Accidental-cosmetic, harmless** | client normalises both: `BrowseApi.kt:573` `root?.optJSONObject("item") ?: root` |
| `episodes: []` for Cinemeta series | **Accidental** (the one measured break) | HEAD `episodesFromMeta()` `LocalHub.kt:2807+` reads only `episodes`/`seasons`; hub reads `videos` (`hub/core/addons.js:2016-2017`); sibling join cannot help because every sibling answer is thin the same way (`LocalHub.kt:1281-1286`). Fix in flight, §5 |
| No `/app/v1/genre`, `/app/v1/addon-catalog` | **Accidental** — nothing documents them as out of scope; the client calls them and paints an error (`SectionActivity.kt:163-170`, `:174`) | grep: zero occurrences of those paths in `LocalServer.kt` |
| No `/app/v1/live/channels` while a playlist can be set | **Half deliberate** — the fallback is documented, the missing route is not | fallback documented at `LiveChannelsActivity.kt:39-54`; `channelsJson()` `LocalHub.kt:760` exists but is never routed; caps would say `live:true` once a playlist is set |
| No community directory / source-setups | **Mixed** — registry refusal deliberate (above); Community tab simply errors | `AddonsActivity.kt:1277-1284` sets `communityDirectoryError` from the 404 |
| LAN add-ons refused on the TV | **Deliberate rule, known-incomplete switch** | gate `publicEndpoint()` `AddonClient.kt:694-708` + `isPublicAddress()` `:795-797`, refusal logged `:724`; at HEAD that same log also swallowed a DNS failure; hub same rule with `ADDON_ALLOW_PRIVATE=1` (`hub/core/addons.js:387-412`); R9 `docs/plans/2026-11-15-launch-readiness.md:106-112`: "standalone needs its symmetric switch … 'run your own add-on server next to the hub' is the single most common thing power users do"; source-level guard `scripts/check-standalone-addon-boundary.js:1-8` pins that the validated DNS answer feeds the socket, so any exception must keep that |
| DNS failure reported as "not public" | **Accidental**, fixed in flight | uncommitted `AddonClient.kt:715-722` — "torrentio.strem.io is exactly that case on this household's network: no A record at all", which is why seeded add-ons show but never fill |
| cap asymmetry (`audioMix`, `hubUpdate` missing; players list) | **Accidental drift** | hub :363-399 vs `LocalHub.kt:655-695`; no gate compares these two maps |

## 4. What "one server-type sync for the whole house" actually needs

Today, per device: standalone keeps its **own** library, progress, reactions, list, prefs under
`filesDir/scenix/` (`LocalHub.kt:56-63`) and the hub keeps them under `hub/data/` with the same JSON shapes
(`hub/core/store.js` header: `{identity:addedAt}`, `{profile:{identity:{positionMs,watchedMs,updatedAt,dismissedAt?}}}`,
`{profile:[identity…]}`). Pairing changes only where the TV asks (`HubEndpoint.kt` — "A paired TV keeps its own page. It
answers nothing about data itself"; `Prefs.hubUrl()/hubToken()` `:104-129`). **Nothing is exported, imported, merged or
compared** — a grep for any sync/export path in `app/src/main/java` finds none. So a household that un-pairs a TV, or
runs three TVs standalone, restarts from an empty Continue row.

Stremio's answer (§1) is instructive precisely because it is *not* a relay: one authoritative datastore per account,
last-write-wins by `mtime`, and a short link code to attach a device. Our smallest honest equivalent, given the files
already match:

| Piece | Exists today | Smallest addition |
|---|---|---|
| Household identity | no id on either side | one `householdId` string written into `settings.json` (hub: `core/settings.js`; TV: `LocalHub.settingsEnvelope()` `:434`); copied at pairing |
| Profile key map | ids differ (`viewer` vs `1000…1003`) | a `profileMap` inside the export payload — never rewrite ids on either side |
| Library + progress + list + reactions | four JSON files, same keys | `GET /app/v1/sync/export` → one object `{householdId, profiles, library, progress, list, reactions, exportedAt}`; `POST /app/v1/sync/import` applying **mtime/updatedAt-wins** per identity (progress already carries `updatedAt`, `store.js` header) |
| When it runs | pairing writes URL+token (`MainActivity.kt:210`) | two calls: on pairing (TV pulls from hub, then offers "bring this TV's own progress along"), and on un-pairing (TV keeps its copy). No cron, no CRDT |
| Conflict story | none | state it in one log line + one Settings row ("N items kept from this TV, M taken from the hub") — same honesty vocabulary as `capabilities()` :363-366 |
| Add-on set parity | TV seeds 4 manual add-ons `:122-135`; hub has the household's set | include installed add-on URLs+config in the same export, so a re-imaged TV does not need the owner to re-paste URLs (this is the maintenance complaint) |

Explicit non-goals: no new daemon, no device-to-device mesh, no second catalogue relay. Bytes stay local to whoever
plays them (`/app/v1/local/`, `/app/v1/torrent/`, `/app/v1/transcode/` on the TV; gateway/remux on the hub) — exactly
the Stremio split of central facts, local plumbing.

## 5. Next two working days

| # | Change | Files | Risk | Verify on device | Status |
|---|---|---|---|---|---|
| 1 | Land and prove the series-meta fix: read Cinemeta `videos`, dedupe by `(season, number)`, keep the "published no episodes" log | `core/LocalHub.kt:2807+` (uncommitted) | low — one reader, keyed dedupe already reviewed | `curl -s "http://<tv-ip>:8787/app/v1/meta/tt0944947?type=series&profile=viewer" \| jq '.item.episodes\|length'` → expect `73`, matching `curl -su scenix:$TOKEN "http://<hub-lan-ip>:8788/app/v1/meta/tt0944947?type=series&profile=1000" \| jq '.episodes\|length'`; then a screenshot of the Episodes menu | **IN FLIGHT** |
| 2 | Land the hub-authority add-on exception **and** the DNS-honesty line, keeping the pinned-DNS rule intact | `core/AddonClient.kt:160-186, 710-734` (uncommitted) | medium — SSRF surface; must not widen to "all LAN" | install `http://<hub-lan-ip>:8788/manifest.json` from the TV's Add-ons screen in standalone; logcat must show no `blocked non-public add-on endpoint (<hub-lan-ip>)`; `curl -s "http://<tv-ip>:8787/app/v1/addons" \| jq '.addons[].provenance'` shows it; then try `http://192.168.0.99:9/manifest.json` and confirm it is still refused | **IN FLIGHT** |
| 3 | Route `/app/v1/live/channels` on the TV from the same `channelsJson()` the row uses, so the wall + lineup work without a hub | `core/LocalServer.kt` (after :140), `core/LocalHub.kt:760` | low-med — shape drift vs hub :6941 (`channels`,`rows`,`genreFacets`) | `curl -s "http://<tv-ip>:8787/app/v1/live/channels?profile=viewer" \| jq 'keys'`; screenshot Live Channels "My lineup" reordering | open |
| 4 | Answer `/app/v1/genre` and `/app/v1/addon-catalog` standalone-style (cached library + the installed catalogues' genre/search extras) instead of 404 | `core/LocalServer.kt`, new `genreJson()`/`addonCatalogJson()` in `core/LocalHub.kt` (reuse `searchJson()` `:1114`) | med — must keep kids/adult ceiling filters (`kidsCeiling`, `isAdultContent` in `searchJson`) or a category page leaks titles Home hides | tap a Category tile on a standalone TV: grid fills instead of the plate at `SectionActivity.kt:186-190` | open |
| 5 | Sync export/import v0 (§4 rows 1-3) with mtime-wins, plus one Settings row naming what moved | new `syncJson()`/`applyImport()` in `core/LocalHub.kt`, routes in `core/LocalServer.kt`, `hub/index.js` beside :7959, call from pairing (`plugins/nav/PairingScreen.kt`, `MainActivity.kt:210`) | med — merging can lose a household's history if it overwrites; keep both copies behind `…importedAt` and never delete | pair a fresh TV: `curl -s "http://<tv-ip>:8787/app/v1/home?profile=viewer" \| jq '.rows[0].items\|length'` non-zero for Continue before opening anything; log line `sync imported …` | open |
| 6 | Parity gate for the capability map (`audioMix`/`hubUpdate`/players drift) added to the existing family | `scripts/check-addon-control-parity.mjs` pattern, new `scripts/check-caps-parity.mjs` | low | `node scripts/check-caps-parity.mjs` exit 0; diff the two `capabilities` blocks by hand once | open |
| — | Hub discovery / paired-hub listing (seeds + bounded /24 sweep + SSDP announce fix) | `core/HubDiscovery.kt`, `plugins/nav/PairingScreen.kt`, `hub/core/discovery.js` (all uncommitted) | — | the pairing screen lists `<hub-lan-ip>:8788` with UDP blocked | **IN FLIGHT** |
| — | ScenixTube-mode UX | `YouTubeActivity.kt`, `YouTubeSig.kt` (uncommitted) | — | screenshot the mode entry from Home | **IN FLIGHT** |

## Friday tickets (smeta)

| # | Change | Files | Risk | Verify on device | Status |
|---|---|---|---|---|---|
| 7 | Decide whether the TV needs the hub's canonical genre list (`hub/core/catalogs.js:80-95` — `STANDARD_GENRES` + `resolveGenreName`, which turns a tile slug into the words addons filter on when nothing is cached). **`declaredGenreOption()` (`core/LocalHub.kt:1276+`) already covers the cold-box case** by resolving the request from each catalogue's own declared `genre` extra options, so this may be a no-op — measure before writing code. | `core/LocalHub.kt`, compare with `hub/index.js:7071-7110` | low — measurement first | after build #4: `curl -s "http://<tv-ip>:8787/app/v1/genre?name=Sci%20Fi&profile=viewer" \| jq '.items\|length'` vs the same route on `<hub-lan-ip>:8788`; also `sci-fi`, `scifi`, `Crime`, and log which spelling each catalogue declares | open (Friday) |
| 8 | Hold adult live-TV groups out of the family rail by default (done TV-side in `core/LocalHub.kt`: `adultGroupWords` + one `liveGroupHidden()` helper applied at all five live sites, reported to the UI as `live.adultGroups`). **The hub needs the same rule** because a paired TV's rails come from the hub (`BrowseApi.kt:718` → `HubEndpoint.base()`): one `hiddenGroups(live)` helper used at `hub/providers/live-tv.js:577` (`selected()`) and `:588` (`channelList()`), plus `groupsShown: []` in `hub/core/settings.js:54`. Same item covers the Settings row that reads `live.adultGroups` and writes `live.groupsShown` — nothing before, since this playlist publishes no adult group so the row would open empty (`adultGroups: []`). Measured census behind the rule: `in.m3u` = 24 atomic groups, none adult; iptv-org taxonomy = 1 adult category. | `hub/providers/live-tv.js`, `hub/core/settings.js`, `SettingsActivity.kt` (settingsux) | low-med — changes what a *different* playlist publishes | swap the playlist for one that publishes `XXX`: hub and standalone TV both drop it while `Adult Swim` survives; reveal it: `PUT /app/v1/settings` with `{"live": … "groupsShown":["XXX"]}` → rail count goes back up | open (Friday) |



| 9 | Rail glyph ink is not actually themed: `core/LeftRail.kt` reads `color.railInk / railInk2 / railFocusInk`, but **no shipped pack defines those three keys** (grep count 0 across `app/src/main/assets/theme-*.json`), so all five themes paint every rail glyph from the component defaults — idle `#B9C6D2`, focused `#0A0F14` on a white pill. Measured while renaming the tube door: the fills authored inside `ic_rail_youtube.xml` never survive runtime either, because `setColorFilter` tints every opaque pixel, so the mark is a flat silhouette in host ink. Decide per-theme values or delete the keys; either way it re-opens byte/token parity and needs the 14 goldens recaptured (`nav.rail.left`, `nav.top`, `glass.nav`). | `design-system/tokens/themes/*`, `core/LeftRail.kt`, goldens | med — it is a style change, and "each theme keeps its own bar" is a standing rule | after recapturing the 14 goldens, compare `nav.rail.left/focused` across scenix-ps5, dark, kids, scene, ember: glyph ink should differ per pack or the keys should be deleted as dead | open (Friday) |

| 10 | Genre shelf **count** parity, not spelling parity. After the tag-matching fix every TV row is 100% tagged (`items == tag-matching`, e.g. Crime 96/96, Sci Fi 96/96), while the hub merges untagged items into its shelves (Sci Fi 145 with 5 untagged, **War 152 with 91 untagged**, Crime 179 with 19 untagged). The TV answers fewer because it deliberately takes 2 catalogues per add-on under a 120-item ceiling — a budget, not a bug. Decide whether to widen the budget for the standalone box (and what it costs in first-press latency, measured 2–3 s today) or declare the difference in the parity doc. | `core/LocalHub.kt` genre fan-out budget; compare `hub/index.js:7071-7110` | med — more catalogues per press means slower first press on a cold box | same four spellings on both boxes, wall-clock per request recorded; then open the genre page on the TV and count rows to the fold | open (Friday) |

The bare-id 404 body wording (`{"error":"unknown title"}` vs the hub's `{"error":"not found","identity":…}`) and `/app/v1/source-setups` answering 404 on the TV where the hub answers 403 + `gate: settings-lock` are tracked separately by lead in the same parity pass; not touched tonight.

## Sources (external)

Canonical third-party links (SmartTube repo/version, Stremio files, Immich demo box, household IPs) live in
one table in [EXTERNAL-REFERENCES.md](EXTERNAL-REFERENCES.md) — check there before searching again.

- [Stremio/stremio-core README](https://raw.githubusercontent.com/Stremio/stremio-core/master/README.md) ·
  [constants.rs](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/constants.rs) ·
  [types/addon/request.rs](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/types/addon/request.rs) ·
  [addon_transport/http_transport/http_transport.rs](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/addon_transport/http_transport/http_transport.rs) ·
  [types/api/request.rs](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/types/api/request.rs) ·
  [types/library/library_bucket.rs](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/types/library/library_bucket.rs) ·
  [models/streaming_server.rs](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/models/streaming_server.rs) ·
  [models/player.rs](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/models/player.rs) ·
  [runtime/msg/action.rs](https://raw.githubusercontent.com/Stremio/stremio-core/master/src/runtime/msg/action.rs)
- [Stremio/stremio-service README](https://raw.githubusercontent.com/Stremio/stremio-service/master/README.md) ·
  [src/server.rs](https://raw.githubusercontent.com/Stremio/stremio-service/master/src/server.rs) (spawns the bundled
  `server.js` under `stremio-runtime` with `FFMPEG_BIN`/`FFPROBE_BIN`; there is no separate public "stremio-server" repo —
  `api.github.com/repos/Stremio/stremio-server` 404s, and `.gitmodules` lists only flatpak tools)
- [Stremio/enginefs README](https://raw.githubusercontent.com/Stremio/enginefs/master/README.md) (HTTP/FUSE layer over
  torrent-stream engines — the older local streaming piece)
