# External references — the links that matter, in one place

Written because this session re-derived the same URLs several times (and Pegify memory refuses writes for
this chat: *"no admitted Pegi for this chat"*). If a fact below was measured, it says so; if it is only a
link, treat it as a lead and measure before relying on it.

## SmartTube (`org.smarttube.stable`) — last-resort handoff, never named on screen

| What | Value | How it was established |
|---|---|---|
| Repo | <https://github.com/yuliskov/SmartTube>, default branch `master`, ~36k stars | `GET api.github.com/search/repositories?q=SmartTube` → `yuliskov/SmartTube` at 36,451 stars; `SmartTubeLegacy` / `SmartTubeIOS` are not the one we run |
| Installed on our TV | package `org.smarttube.stable`, **versionName 32.56** | `adb -s 192.168.0.45:5555 shell dumpsys package org.smarttube.stable` |
| Not debuggable | `run-as org.smarttube.stable` → "package not debuggable"; its private prefs/db are not readable from this desk | same dumpsys + run-as probe |
| Submodules | `SharedModules` → <https://github.com/yuliskov/SharedModules> (76 MB, holds `appupdatechecker2`), `MediaServiceCore` → <https://github.com/yuliskov/MediaServiceCore> (943 paths) | raw `.gitmodules`; `settings.gradle` includes `:smarttubetv`, `:common`, vendored `leanback-1.0.0`, `fragment-1.1.0` |
| History UI entry point | `smarttubetv/src/main/java/com/liskovsoft/smartyoutubetv2/tv/launchers/HistoryLauncherActivity.java` — a thin launcher into `BrowsePresenter`; the rows arrive as `com.liskovsoft.mediaserviceinterfaces.data.MediaGroup` | raw file fetched (587 B), imports read |
| Server-side history shape | test fixtures `youtubeapi/src/test/resources/browse/tv/history.json` and `history_25.01.2023.json` | MediaServiceCore tree listing — their parser is fed an InnerTube **browse** payload for the History shelf |
| A continue row exists even unsigned | fixtures `browse/tv/home_continue_usigned.json`, `next/next_continue_signed.json` | same tree listing (**lead, not read**: filenames only) |

**What this settles.** SmartTube keeps its own in-app watch list and merges it with whatever InnerTube will
answer. Our keyless measurement (19 Nov, cookieless, public key) says the account-backed half is not
reachable for us: `FEhistory` → **401**, `FElibrary` → 200 but **zero video ids** (a sign-in shell), and the
watch-later playlist `SPAAKwuqylEeBGGx2xOrwLU` → **400**, on ANDROID *and* TVHTML5 clients. So the honest
ScenixTube design is **our own list on this TV**, with no promise of the viewer's YouTube account history.
That is what `app/src/main/java/com/scenix/tv/core/TubeLibrary.kt` does: cap 100, newest-first,
profile-scoped prefs keys, auto-record after `HISTORY_MIN_WATCH_MS = 30_000`.

## Stremio — the parity/adoption comparison target

Cited inline in [STANDALONE-PARITY.md](STANDALONE-PARITY.md) §Sources and in
[BETTER-THAN-STREMIO.md](BETTER-THAN-STREMIO.md): `stremio-core` (`src/types/addon/request.rs`,
`src/constants.rs` with `CATALOG_PAGE_SIZE = 100`, `src/models/player.rs`,
`src/models/streaming_server.rs`), `stremio-web` development branch
(`src/routes/Board/StreamingServerWarning/StreamingServerWarning.tsx`,
`src/components/NavBar/HorizontalNavBar/SearchBar/useLocalSearch.js`,
`src/core/types/models/LiveTvGuide.d.ts`) and
[stremio-service](https://raw.githubusercontent.com/Stremio/stremio-service/master/README.md).

## Immich — read-only client target

| What | Value |
|---|---|
| Real household server (do not touch) | `http://192.168.0.24:2283`, **Immich 3.4.1**, nginx | user instruction + `GET /api/server/version` |
| Throwaway demo | `http://192.168.0.90:2283`, same version, seeded albums `Goa 2024` (43 assets) and `Family` (20); teardown in [IMMICH-DEMO.md](IMMICH-DEMO.md) | stood up 18 Nov on `nagraj@192.168.0.90`; every contract fact in `core/ImmichClient.kt` carries a curl receipt against it |

## Typing into the TV from a phone — the shape that actually works

Measured on build #4 (`lastUpdateTime 2026-11-19 07:26:49`) while verifying the Settings field flow:

- `POST /app/v1/remote/send` needs **`{"token":"<32-hex>"}` in the body**. The short `t=` parameter is only
  the GET query key for `/events`; sending without `token` answers **404**
  `{"ok":false,"error":"no such remote session","expired":true}` — a confusing body for a missing argument.
- Get the token from the QR screen the TV is showing: `uiautomator dump` then read the `remote?t=…` value.
- Delivery is polled, not pushed: the TV picks the queue up in **~3–4 s idle**, ~0.7 s while a phone holds
  the event stream open. A dump taken immediately after the POST shows an empty field — that race, not a
  bug, produced the first "phone typing doesn't work" verdict. Wait 6–8 s, then dump.
- Proof it works: a 35-char add-on URL and a deliberate `abc123` suffix landed in the **same** focused
  EditText with no keypad open, and `Settings panel → add-on URL field` measured **2 presses**.

## This household's boxes

| Box | Address | Notes |
|---|---|---|
| Hub | `nagraj@192.168.0.24`, `PORT=8788 node index.js`, log `~/scenix/hub.log` | deployed file shas recorded per commit in [STANDALONE-PARITY.md](STANDALONE-PARITY.md) |
| TV | Sony BRAVIA VU1, Android 11 / SDK 30, `adb 192.168.0.45:5555`, app `com.scenix.tv`, own local API on `:8787` | a fresh install sits at profile select until a profile is picked — the local API answers `http=000` before that, so scripts must print the status code before trusting any body |
| Demo box | `nagraj@192.168.0.90` (ssh password in the Immich demo doc) | Ubuntu aarch64; also runs a pre-existing `hasura/graphql-engine:v2.48.0` container and `127.0.0.1:5432` — not ours, don't touch |

### Innertube 401 comes in two shapes - the body size tells you whether the header left at all

Measured on the demo probes (bodies kept at `/tmp/tube/r1.json` 642 B and `/tmp/tube/resp.json` 507 B):

| ask | HTTP | body | message | extras |
|---|---|---|---|---|
| `browse FEhistory`, no header (today's keyless path) | 401 | 642 B | "Request **is missing** required authentication credential…" | `status: UNAUTHENTICATED`, no `reason` |
| same ask + `Authorization: Bearer <invalid>` | 401 | 507 B | "Request **had invalid** authentication credentials…" | `status: UNAUTHENTICATED`, `errors[].reason: "authError"` |
| `FElibrary` | 401 | 642 B / 507 B | same two shapes | same extras |

Reading a signed-in probe on the TV: the 642-B shape means the plugin never sent the Authorization header
(a `postJson` hook bug - code's fault); the 507-B `authError` shape means the header left but the token is
bad or expired (a TubeAuth refresh problem); 200 with video ids means account rows are feasible.
