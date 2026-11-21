# HUB TOPOLOGY — one hub, on `192.168.0.24`, not on the laptop

Binding owner ruling, 2026-11-21, verbatim: *"we already have a hub .24 then why still running hub on my
this Mac? don't use mac for hub and keep/use of .24 only."*

## The rule

| | |
|---|---|
| Canonical hub | `http://192.168.0.24:8788` (host `OverVU`) |
| Hub code + data | `/home/nagraj/scenix/hub` (owner `nagraj`) |
| Supervisor | `/home/nagraj/scenix/hub-watchdog.sh` (has been keeping it up for ~37 h) |
| Health endpoint | `GET /healthz` → `{"status":"ok","hub":"scenix-hub","version":"0.1.0","port":8788,…}` |
| Never again | a **Mac-hosted** hub. The laptop's LAN address moves (it went `.171` → `.177`), which is what
broke every hub-backed screen at once and read as "the app is broken". A Mac hub was stopped on 2026-11-21
and must stay stopped. |

## What the TV does when the hub moves

The TV no longer depends on anybody re-typing an address. `core/HubWatch.kt` retries its saved origin, then
runs one LAN search per minute and follows the hub through `core/HubMovePolicy.kt`, which adopts a new
address only when:

* the network yields **exactly one** hub, and
* that address differs from the saved one, and
* the **effective port matches** (`URI.port`, else 443/80 by scheme) — so a different service on a different
  port can never be adopted by accident.

Discovery itself sweeps `/24` addresses × every port a hub has ever answered on (not just `8788`), with a
**900 ms** read window per probe. That window size is measured, not guessed: the canonical hub's `/healthz`
body carries ~794 live-channel entries and did not finish reading inside 350 ms, so 505 swept addresses
reported **zero** hubs while the hub was demonstrably alive.

Proof on device (p34):

```
ScenixHubWatch: nothing answered for http://192.168.0.171:8793; searching this network once for its new address
ScenixDiscover: asked 1 known + 505 local addresses … LAN search found 1 hub(s)
→ DEVICE SETUP listed http://192.168.0.24:8788 under DISCOVERED → CONNECT THIS TV → profiles loaded
```

## Reaching the hub from here (measured, do not re-derive)

| From | To | Result |
|---|---|---|
| TV `192.168.0.45` | `.24:8788` | works, ~3 ms |
| Mac | `.24:8788`, `.24:8793` | **blocked** (`curl` → `000`) |
| Mac | `.24:22` over SSH (`~/.ssh/config` → `pegify-ci-24`, `overvu-agent`) | works; logged in as `agent`, which **cannot read `/home/nagraj`** |

So hub-side inspection has to be done *from the television*:

```bash
adb -s 192.168.0.45:5555 shell 'printf "GET /healthz HTTP/1.0\r\n\r\n" | nc -w 5 192.168.0.24 8788'
```

The health path is `/healthz`. `/api/health` and friends return `{"error":"not found"}`.

## Profiles on this hub (test policy)

| id | name | gating |
|---|---|---|
| 1000 | Adult 1 | pin |
| 1001 | Adult 2 | — |
| 1002 | Kid 1 | maxAge 15, languages hin/eng/pan |
| 1003 | Kid 2 | maxAge 11, languages hin/eng |

Owner rule for every on-device test: **Kid profiles only** — *"TV pe kuch bhi Adult content run nahi karna
hai. sirf Kids wale content se he tum test kar sakte ho."*
