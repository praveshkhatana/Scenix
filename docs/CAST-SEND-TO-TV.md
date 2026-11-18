# Cast / "Send to TV" — measured state and costed options

Owner's ask: **"ios & android se cast bhi support hona chaiye."**

Status of this document: **measurement pass only.** It was cut short at the lead's park
("cast is sab ke baad karenge") — nothing was implemented, nothing was deployed, no device state was
changed by a launch. Every number below was read from the real Sony BRAVIA VU1 at adb serial
`192.168.0.45:5555`, from this repository, or from the live LAN on 2026-11-19 ~02:50–03:10 IST.
Items marked **(not measured)** are the ones still open for the next session.

Probe target identity (so the numbers can be re-checked):

| property | value |
| --- | --- |
| `ro.product.model` | `BRAVIA VU1` |
| fingerprint | `Sony/BRAVIA_VU1_UC/BRAVIA_VU1:11/RTT7.210105.001/366.60436:user/release-keys` |
| Android | `11` (SDK `30`) |
| installed packages | `125` (`pm list packages \| wc -l`) |
| our app | `com.scenix.tv`, TV-only (`android.software.leanback` required) |

---

## 1. What this BRAVIA already gives for free

### 1.1 System-level Chromecast receiver — **present and live**

`pm list packages | grep -iE "cast|dial|airplay|chromecast"` returns, among others:

```
package:com.google.android.apps.mediashell     <- the Chromecast receiver shell
package:com.boost.airplay.receiver             <- third-party user install
package:com.smartdevice.tv.aircast             <- third-party user install
```

`dumpsys package com.google.android.apps.mediashell`:

```
versionName=3.72.446070
flags=[ SYSTEM HAS_CODE ALLOW_CLEAR_USER_DATA UPDATED_SYSTEM_APP ALLOW_BACKUP ]
Activity:  com.google.android.apps.cast.mirroring.MirroringActivity
           com.google.android.apps.mediashell/.settings.CastSettingsActivity
Service:   com.google.android.apps.cast.CastReceiverProxyService
           com.google.android.apps.mediashell/.CastReceiverService
           com.google.android.apps.mediashell/.MediaShellCastReceiverService
           org.chromium.chromecast.shell.CastBrowserService
           com.google.android.apps.mediashell/.ChromecastGcmListenerService
           com.google.android.libraries.cast.tv.warg.service.WargService
             Action: "com.google.android.libraries.cast.tv.warg.service.START"
           com.google.android.apps.mediashell/.ClientAuthProviderService
             permission com.google.android.apps.mediashell.permission.CAST_AUTH
           android.media.MediaRoute2ProviderService:
             com.google.android.apps.mediashell/.mediarouter.MediashellMediaRouteProviderService
```

Read that list as three separate capabilities the TV owns without our app:
a **Chromecast receiver** (`CastReceiverService` + `CastBrowserService`, i.e. the `org.chromium
casting` shell), a **Cast-Connect-for-Android-TV host** (`WargService` — the Google route a native
sender lands in), and **screen mirroring** (`MirroringActivity`).

Google Play Services, which any Cast SDK path needs, are installed: `com.google.android.gms`,
`com.google.android.gsf`. There is **no GMS gap on this set.**

### 1.2 Network proof — DIAL and the Cast TLS channel are answering right now

mDNS browse (`dns-sd -B <type> local.`) on the household LAN:

| service type | result |
| --- | --- |
| `_googlecast._tcp` | **TV advertised**: `BRAVIA-VU1-6c91f87592b7b30940f248b74f8d9a90` |
| `_airplay._tcp` | only `Pravesh's MacBook Pro` (×2 interfaces) — **not the TV** |
| `_mediaremotetv._tcp` | **zero records** (empty output) |
| `_raop._tcp` | only the MacBook (`AA037D2A585B@Pravesh's MacBook Pro`) — not the TV |
| `_hap._tcp` (HomeKit) | `Magic-Switch-S1E-8C28`, `Doorbell Repeater-109C`, `Home Assistant Bridge 07F353` — **not the TV** |

Resolved cast record (`dns-sd -L`):

```
...can be reached at 6c91f875-92b7-b309-40f2-48b74f8d9a90.local.:8009
id=6c91f87592b7b30940f248b74f8d9a90 cd=519780D6ADE5E0E791230BD8B0548A92 rm=140CE3459C3425F1
ve=05 md=BRAVIA VU1 ic=/setup/icon.png fn=BRAVIA VU1 ca=264709 st=0 bs=FA8F53A598AC nf=1 ct=FE0E73 rs=
```

TCP reachability of `192.168.0.45` from the Mac:

```
8008 OPEN     (DIAL / Chromecast HTTP)
8009 OPEN     (Cast TLS channel)
8787 OPEN     (our app's LocalServer)
3689 closed   7000 closed   5000 closed   3000 closed   (DAAP / RAOP / AirPlay-ish ports)
```

`curl http://192.168.0.45:8008/ssdp/device-desc.xml` → **HTTP 200**, and it is a real DIAL device:

```
Application-URL: http://192.168.0.45:8008/apps/
<deviceType>urn:dial-multiscreen-org:device:dial:1</deviceType>
<friendlyName>BRAVIA VU1</friendlyName> <manufacturer>Sony</manufacturer>
<modelName>BRAVIA VU1</modelName>
<UDN>uuid:6c91f875-92b7-b309-40f2-48b74f8d9a90</UDN>
<serviceType>urn:dial-multiscreen-org:service:dial:1</serviceType>
```

`GET :8008/apps` → `204 No Content` (nothing currently cast). `GET :8008/plugins` → `404`.
`GET :8008/old/le-app-list.html` → `404`.

`dumpsys media_router` (legacy v1 router, for completeness): only two clients (`android` pid 663
trusted, `com.google.android.tv.remote.service` pid 1119), `mProviders.size()=0`, `<no providers>`.
mediashell publishes through the **MediaRoute2** provider service above, which is instantiated on
discovery — so this dump is not evidence that casting is absent; the mDNS + 8008/8009 + package
evidence is.

### 1.3 AirPlay — installed as *apps*, not as a system receiver

`pm list packages -f | grep -iE "cast|airplay"` gives exactly two AirPlay things, and both are
user installs in `/data/app`:

```
com.boost.airplay.receiver      versionName=1.5.1    firstInstall 2025-09-06  lastUpdate 2026-08-06
                                                       flags=[ HAS_CODE ALLOW_CLEAR_USER_DATA ]  (not SYSTEM)
com.smartdevice.tv.aircast      versionName=V3.1.2(2610270956)-airplay
                                firstInstall 2025-09-06  lastUpdate 2026-10-31
                                                       flags=[ HAS_CODE ALLOW_CLEAR_USER_DATA ALLOW_BACKUP ]
```

Both report `stopped=true notLaunched=true enabled=0` at probe time — installed, never running.
Combined with 1.2 (no `_airplay._tcp`, no `_mediaremotetv._tcp`, ports 3689/7000/5000/3000 closed):
**this TV offers no system AirPlay receiver right now.** That matches its vintage — an Android 11 /
2021-generation Sony (`RTT7.210105.001`); Sony's built-in "AirPlay and HomeKit" arrived on later
(2023+, newer platform) sets, and nothing in this firmware advertises it. **(not measured:** whether
the owner ever toggled AirPlay on in the Sony Settings UI; if they did, the mDNS answer would appear
without our app.)

### 1.4 Our app contributes nothing to any of this today

`app/src/main/AndroidManifest.xml` (14,522 B) contains **no** `dial_app_name` meta-data, **no**
`MediaRoute2ProviderService`, **no** Cast/Dream/service declarations at all. `app/build.gradle*` has
no cast dependency. So: the Chromecast receiver on this TV is Google's, reachable by YouTube/other
apps — **not** by Scenix.

---

## 2. What the backend already offers a phone (this is where option (a) gets cheap)

### 2.1 The pairing/proxy rule that decides everything

`core/LocalServer.kt:36-53`: the TV serves its own API on `0.0.0.0:8787`, but when the TV is
**paired to a hub**, every path except `/healthz` is answered with `302 → <hubOrigin> + target`.

Consequence, and it is important: for a paired TV there is no such thing as "the TV-side endpoint" —
the hub (`http://192.168.0.24:8788`) is the single origin the phone talks to, and the TV must *poll*
that origin for instructions. Design the handoff around one hub origin; do not design a phone→TV
direct POST.

### 2.2 The phone→TV channel that exists today

Same five routes on both sides (hub `core/remote.js`, 9,544 B; TV `core/RemoteSession.kt`, 8,637 B):

```
POST /app/v1/remote/register   TV, hub auth     {token, code?}        -> {ok, token, code, expiresAt, ttlMs}
GET  /app/v1/remote/events     TV, token        ?t=&after=            -> {events, last, code, expiresAt, phoneSeenAt, closed}
POST /app/v1/remote/send       phone, token     {token, events:[…]}   -> {ok, last}
GET  /app/v1/remote/state      phone, token     ?t=                   -> {ok, open, code, tvListening, …}
POST /app/v1/remote/close      TV, hub auth     {token}               -> {ok}
```

Limits read from source (`core/remote.js:27-38`, `RemoteSession.kt:30-40`): token `^[a-f0-9]{32}$`,
code `^[A-Z2-9]{6}$`, TTL `15 min` refreshed on poll, `MAX_SESSIONS` 32 (hub) / 16 (TV standalone),
`MAX_EVENTS` 256, `MAX_BATCH` 20, `MAX_TEXT` 256. Closed/expired → **410** with `closed:true`;
unknown session → **404** with `expired:true`.

The event grammar is the hard limit — both sides validate identically and reject anything else
(`cleanEvents`, `core/remote.js:66-88` and `RemoteSession.kt:200-221`):

```
{"type":"key","key": one of UP DOWN LEFT RIGHT OK BACK HOME MENU PLAY_PAUSE REWIND FAST_FORWARD DELETE}
{"type":"text","text": 1..256 chars}
```

Anything else → `400 "send 1-20 key or text events"`.

`PhoneRemote.kt` (12,191 B) is the consumer: it mints the session from a pairing rail, polls at
**700 ms** when a phone was seen in the last 30 s, otherwise **3 s**, stops polling and closes the
session when the app leaves the foreground (`noteForeground`), then injects each event through the
foreground Activity's `dispatchKeyEvent` (HOME = clear-top back to `BrowseActivity`; text = focused
`EditText` / `TextTarget`, else open Search with the phrase).

So today the phone can steer the TV but **cannot name a title**. Key-only handoff would mean blind
D-pad navigation — not acceptable.

### 2.3 The deep link already exists

`AndroidManifest.xml` — `MainActivity`, `exported="true"`, `launchMode="singleTop"`:

```xml
<intent-filter>
  <action android:name="android.intent.action.VIEW"/>
  <category android:name="android.intent.category.DEFAULT"/>
  <category android:name="android.intent.category.BROWSABLE"/>
  <data android:scheme="tv"/>
</intent-filter>
```

with `tv://detail/<identity>`, `tv://play/<identity>`, `tv://setup` documented at
`app/README.md:69-72` and parsed in `MainActivity.kt:38, 233` (`ProfilesActivity.kt:63` even holds a
pending `tv://detail|play` route while a profile PIN is being entered). A "play this on the TV"
signal therefore has an existing landing point; no new Activity is needed.

Also note `/app/v1/play` and `/app/v1/switch` are answered by the hub *and* by `LocalServer.kt:230`,
i.e. source resolution is already server-side. **The handoff only needs to carry `profile` +
`identity` (+ episode), never a stream URL.**

### 2.4 The phone web client has no such button (measured)

Grep of `hub/web/js` + `hub/web/*.html` for `cast|sendtotv|playontv|on tv|remote/send|remote/register|8787`:

| hit | meaning |
| --- | --- |
| `web/js/icons.js:48` — `cast: '<path …>'` | an unused cast **glyph**, ready to reuse |
| `web/js/features.js:23-27` — `heroCast`, `cardCast`, `detailCast` | **actor credits** flag, not Chromecast |
| `web/js/plugins.js:93-96, 144-145, 839-842`, `screens/home.js:320-339` | actor-name chips (`castNames`) |
| `web/remote.html:214` — `fetch('/app/v1/remote/send', …)` | the dedicated remote page; **only** key/text |

There is **no "Play on TV"/"Send to TV" action anywhere**: not in `screens/detail.js`
(32,891 B — its `.detail-actions` row holds Play/Resume, My List, restart, trailer: lines 123-194),
not in `js/player.js` (42,728 B) or `screens/player.js` (66,640 B). `js/api.js` (320 lines) has one
endpoint per route and carries **no** device/TV call. Measured total of the web client files listed
above: **911,110 B**.

---

## 3. The four options, costed

### (a) In-app "Send to TV" button in the phone web client — **recommended**

What it is: a second button beside Play on the detail page (and a menu item in the web player) that
posts the title to the hub; the TV, already polling `/app/v1/remote/events`, opens `tv://play/<id>`.

Measured cost basis:
- Phone side: one button + one API call in a codebase that already has both patterns. Detail-page
  action row is ~10 lines of element construction (`screens/detail.js:123-194`); `api.js` needs one
  line per route.
- Backend: the existing channel rejects non-key/text events **by validation, not by architecture** —
  the queue, TTL, token, polling, and injection plumbing are all there. Two `cleanEvents()` branches
  plus one `inject()` branch is the whole backend change (§4).
- Works from iPhone Safari and Android Chrome with **no install**, over the same LAN origin the
  phone already uses for everything else (same-origin → no CORS, no mixed content, no cert).
- Press count today (there is no path at all, so this is the minimum achievable): **1 press** on the
  detail page, provided a remote session is live — which costs opening the pairing rail on the TV
  once per app launch (Settings → Remote, or the QR). Nothing exists to make it 0 presses without a
  second, always-polling channel.

Risks: depends on a live session (see §4 fallback wording); the phone must be on the hub's network;
one TV per household is assumed unless the contract carries a device id.

### (b) DIAL receiver so a ChromeCast-style button lands in **our** app

Feasibility on this model is **high** — the DIAL device is live (§1.2), mediashell is present, GMS is
present. The missing half is ours: our manifest declares no `dial_app_name`, so a sender's app list on
this TV does not contain Scenix. Adding that meta-data to an exported LAUNCHER activity makes
`http://192.168.0.45:8008/apps/<OurName>` exist for senders that do plain DIAL.
**(not measured:** the per-app probe `GET/POST :8008/apps/<name>` was not run before parking; nor
was a real DIAL launch from a sender. On Android TV a *custom* DIAL name is honoured for senders that
speak plain DIAL; the Google Cast SDK senders route through the Cast channel/WARG instead of arbitrary
DIAL names, which is why (b) alone will not make YouTube's cast button land in Scenix — it lands in
Google's receiver.)
Cost: manifest metadata + a small intent handler; risk = only the apps that speak raw DIAL benefit,
so the payoff for *our* catalogue is thin next to (a).

### (b)→(c) Google Cast Connect / Cast SDK receiver (`play-services-cast-tv`)

This is the path that makes the **ChromeCast-style cast button carry our own content** (sender app →
our receiver, with a media session on the TV). Requirements measured present: GMS + mediashell +
WARG service, so **no GMS gap on this model**. Unknown/unmeasured: the AAR's contribution to our APK.
Baseline build sizes on file: full **397,437,294 B**, lite **109,915,991 B**. **(not measured)** — no
`app/build/outputs/*.apk` was inspected and no dependency tree was resolved this session, so treat any
delta as TBD; also unresolved: whether a self-hosted sender (our own web player acting as a Cast
sender) is acceptable, since the Cast SDK on Android TV means the Google Cast **license/branding**
obligations and a sender-side Cast Design checklist. Recommendation: measure `-Xmx`-free by adding the
dependency and diffing `app/build/outputs/apk/*` sizes before deciding — not done here.

### (d) AirPlay for iOS only

Answer with evidence: **no.** Not system-provided on this set (§1.3: no `_airplay._tcp`,
no `_mediaremotetv._tcp`, ports 3689/7000/5000/3000 closed, only two third-party receiver apps
installed and both stopped). Can an app register as an AirPlay audio/video target on Android TV?
There is **no platform API** for that — what exists is either the vendor's own system receiver
(Sony, newer models only) or apps that ship their own AirPlay stack (`com.boost.airplay.receiver`,
`com.smartdevice.tv.aircast`, both user-installed here, both non-system). We would be licensing /
maintaining a private AirPlay implementation (FairPlay + RAOP/HAP pairing), which for one household
phone is the worst cost/benefit of the four. Screen-mirroring (iPhone → TV via those apps) is a
*duplicate screen*, not a cast of our catalogue, and it cannot drive Scenix playback state.

---

## 4. The contract to implement when we un-park (nothing shipped yet)

Nothing was implemented or deployed in this pass. The smallest honest change set, with the client
half ready to write in `hub/web/js/**`:

**Reuse the existing remote channel; add one event type.** No new route, no new origin, no CORS work,
works from iPhone Safari and Android Chrome against the single hub origin.

```
POST /app/v1/remote/send
     {token, events:[{"type":"open","identity":"<hub identity>","profile":"<id>",
                      "season":<int?>,"episode":<int?>,"positionMs":<int?>}]}
       -> existing 200 {ok,last} | 400 | 404 expired | 410 closed
```

Validation to add in **both** `cleanEvents()` implementations so the two halves stay identical:
`open` accepts `identity` (non-blank, ≤256 chars), optional `profile` (≤64), optional non-negative
integers `season`/`episode`/`positionMs`; batch limit stays 20.

TV side (`PhoneRemote.inject`) gains one branch: build
`Intent(Intent.ACTION_VIEW, Uri.parse("tv://play/" + identity))` (detail when only an identity is
known) with the extras the deep-link parser already accepts, started from `currentActivity`.
Ownership this pass: `LocalServer.kt`, `LocalHub.kt`, `AddonClient.kt`, `YouTube*` are being edited by
other agents — untouched here, deliberately.

Fallback wording for the phone UI (measured states, not invented ones): 410/404 → "open Scenix on the
TV and tap Remote once"; `tvListening:false` → "the TV stopped listening".

Press count: **1** press on the detail page once a pairing session is live; the pairing rail costs
one visit per app launch today (Settings → Remote / QR). A 0-press variant needs an always-poll
channel keyed by device, which does not exist yet.

**Remaining unknowns for the next session:** DIAL `/apps/<name>` probing and a real sender launch;
APK delta for `play-services-cast-tv` vs the 397,437,294 B full / 109,915,991 B lite baselines;
whether the owner has Sony AirPlay switched on in Settings (re-run
`dns-sd -B _airplay._tcp local.` while the TV's AirPlay setting is enabled).
