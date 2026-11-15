# Built-in BitTorrent streaming engine (`hub/engines/builtin/`)

Status: implemented, zero dependencies outside the Node standard library, speaks the TorrServer HTTP subset
`hub/core/gateway.js` already consumes. Nothing else in the hub had to change for it to exist.

## Why this exists

With the shipped defaults (`GATEWAY=off`, `TORR_URL=http://127.0.0.1:8090`) a press on a torrent source answers
404 `{"code":"torrents-need-gateway"}`: the hub knows how to proxy a P2P stream but nothing on the machine can
produce one. The usual answer — install TorrServer — means asking a home user to fetch, run and keep updated a
separate Go daemon. This engine is the version where `node hub/index.js` is the whole installation.

It is also a **streaming** engine, not a downloader, which changes the ordering rules: pieces are fetched
sequentially around where the viewer is sitting, with a critical band immediately ahead of the play head and a
cheaper play-ahead band behind it, rather than rarest-first from byte 0. That single difference is what makes
the difference between "starts in two seconds and never buffers" and "buffers twice a minute".

## Licensing stance

* **The built-in engine is MIT**, like the rest of Scenix. It is a reimplementation from the public BitTorrent
  specification documents (BEP 3 wire protocol, BEP 5 DHT, BEP 9 extension protocol / metadata transfer,
  BEP 10, BEP 15 UDP tracker announce, BEP 19 web seeds, BEP 23 peer id convention, BEP 27 private flag) plus
  bencode as described in that same spec. No source file, translation unit or embedded resource from any GPL
  BitTorrent program is present in this repository; nothing here links against, FFI's into, or embeds a torrent
  library. Speaking a documented wire protocol to third-party peers creates no derivative-work relationship.
* Consequence worth having: because it is MIT, the engine may run **in the same process** as the hub later (the
  HTTP server is a thin shell around `EngineFS`, which is a plain CommonJS module). Today it runs as a child
  process purely so that a protocol bug cannot take the hub down with it.
* **TorrServer MatriX stays optional and out-of-process.** It is GPL-3 and written in Go; the hub talks to it
  over its HTTP API, on a socket, exactly as it talks to this engine. Nothing GPL is linked, imported or shipped
  inside this repository — installing it is the user's choice, and the hub's licence is unaffected either way.
* The numeric defaults (`btMaxConnections 55`, request timeout 4000 ms, soft cap 2621440 B/s, hard cap
  3670016 B/s, `btMinPeersForStable 5`, …) are the values published in stremio-server's own configuration. They
  were taken as *numbers*, since a tuning constant is not copyrightable expression; no source from that project
  was copied into these files, and the code here shares no structure with it beyond what the BEPs describe.

## Running each mode

### 1. Built-in, spawned by the hub (what a fresh install gets)

```
GATEWAY=auto node hub/index.js
```

The supervisor starts `node hub/engines/builtin/server.js --port 0 --cache <DATA_DIR>/engine-cache`, reads the
one machine-readable readiness line (`BUILTIN ENGINE LISTENING http://127.0.0.1:<port>`), and points the gateway
at that address. `--port 0` means an ephemeral loopback port, so several hubs on one machine never fight over
8090. If the child exits before announcing readiness, the hub records "this machine has no built-in engine" and
stops retrying rather than crash-looping. Cache state lives under `DATA_DIR/engine-cache`, never `$HOME`.

### 2. Built-in, run by hand (the mode used for measurement and debugging)

```
node hub/engines/builtin/server.js --port 8090 --cache /tmp/engine-cache
GATEWAY=http TORR_URL=http://127.0.0.1:8090 node hub/index.js
```

Flags: `--port` (default 8090, `0` = ephemeral), `--cache <dir>`, `--host` (default `127.0.0.1` — this is not a
public service and binds loopback by default), `--bt-port` (the BitTorrent listen port advertised to trackers
and DHT, default 6881). Unknown flags exit non-zero instead of being ignored. Exit codes: `3` cache directory
unwritable, `4` volume short on space — both are startup failures the supervisor should surface, not retry.

### 3. External TorrServer (unchanged, still supported)

```
GATEWAY=http TORR_URL=http://127.0.0.1:8090 node hub/index.js
# …with TorrServer MatriX started separately by the operator.
```

Useful when the box already runs it, when someone wants its DHT/PEX maturity, or as a comparison baseline. The
hub cannot tell the two engines apart except through `GET /`, which answers `"build":"builtin"` here.

## Engine tuning (all optional, all read from the environment)

| Variable | Default | What it changes |
| --- | --- | --- |
| `ENGINE_PLAYAHEAD_MB` | 32 | how far past the play head pieces are fetched |
| `ENGINE_CRITICAL_MB` | 4 | the band immediately ahead of the head that outranks everything |
| `ENGINE_MAX_CONNECTIONS` / `ENGINE_MIN_CONNECTIONS` | 55 / 35 | peer pool size |
| `ENGINE_BACKGROUND_MB` | 64 | the head window an unwatched torrent pulls on its own, **in bytes**. Chosen from stated numbers rather than taste: the hub's definition of a ready copy is 8 MB (`PREBUFFER_MIN_BYTES`, hub/core/readahead.js) and this engine's own play-ahead is 32 MB (`PLAYAHEAD_BYTES`), so the default is two play-ahead windows — the one a press will consume plus one more, so a first seek does not land on empty cache either |
| `ENGINE_BACKGROUND_PIECES` | 4096 | a ceiling on the number of cache *entries* that window may open, nothing more. It bites only below ~16 KiB pieces; `ENGINE_BACKGROUND_MB=0` turns the pre-roll off entirely. The byte figure is authoritative, the piece figure is a limit |
| `ENGINE_RATE_SOFT_BPS` / `ENGINE_RATE_HARD_BPS` | 2621440 / 3670016 | per-torrent download ceilings; the hard cap is split across live torrents so a background copy cannot starve a viewer |
| `ENGINE_WINDOW_KB` | 512 | the chunk a reader is served at a time — also the read granularity of the HTTP proxy |
| `ENGINE_MAX_LIVE` | 3 | torrents kept connected at once (LRU beyond that go idle, resume preserved) |
| `ENGINE_MAX_MB` / `ENGINE_MIN_FREE_MB` / `ENGINE_MAX_AGE_HOURS` | 8192 / 1024 / 336 | cache directory cap, free-space floor, and LRU age sweep |
| `ENGINE_DHT` | on | `off` disables BEP 5 entirely |
| `ENGINE_CONNECT_TIMEOUT_MS`, `ENGINE_HANDSHAKE_TIMEOUT_MS`, `ENGINE_PEER_IDLE_MS`, `ENGINE_REQUEST_TIMEOUT_MS` | 8000 / 15000 / 180000 / 4000 | peer liveness budgets. The handshake deadline is its own, much shorter than the idle window: ~110-160 sockets per 40 s complete no BitTorrent handshake at all on a live movie swarm, each holding a peer slot for three minutes otherwise. It is not shorter than 15 s: an A/B test on Debian's swarm served the head in 1.5 s with a 20 s deadline and in 12.8 s with an 8 s one, because loaded public peers answer late |
| `ENGINE_BAD_ADDRESS_TTL_MS` / `ENGINE_BAD_ADDRESS_STRIKES` / `ENGINE_BAD_ADDRESS_CACHE` | 300000 / 2 / 2000 | an address is set aside after this many connections that never completed a handshake (or at once if TCP refused it), for this long. Public trackers offer the same dead addresses back on every announce. Banning on the *first* silence cost the Debian swarm its good peers and slowed the head read from 1.5 s to 12.8 s, hence the strike count and the short TTL — carrier NAT puts many real peers behind one address |
| `ENGINE_TRACKER_HTTP_FALLBACK` | on | a UDP announce that answers correctly but names no peers is re-asked over HTTP against the same host, once. Set `0` to keep strictly to the scheme the magnet names |
| `ENGINE_KEEPALIVE_MS` | 45000 | how long a connection may go without us sending anything before we send a BEP 3 keepalive; a choked peer with nothing to give is otherwise silent both ways and the link dies mid-play |
| `ENGINE_SILENT_REQUESTS` | 8 | requests one peer can take and still return no bytes before it is dropped and replaced from the candidate queue |
| `ENGINE_MAX_REJECTS_WHILE_CHOKED` | 12 | REJECT frames from one non-fast peer before we stop asking it while it has us choked (see the BEP 6 note under Protocol coverage) |
| `ENGINE_THIN_REANNOUNCE_MS` | 30000 | minimum gap between re-announces forced by a torrent that has run out of addresses to try; this ignores the tracker's own published interval, which is 900 s on Debian |
| `ENGINE_TRACKER_EMPTY_RETRY_MS` | 15000 | retry delay when an announce succeeded but returned no peers; without it the tracker's interval pins a cold copy for up to 15 minutes |
| `ENGINE_EXTRA_TRACKERS` | six public trackers | comma-separated list injected into magnets that arrive with no `tr=`, which is how hub copies reach the engine; set empty to disable |
| `ENGINE_MAX_TRACKERS` | 8 | cap on trackers announced per torrent, so injected extras plus an announce-list cannot stampede |
| `ENGINE_DHT_RESEED_MS` / `ENGINE_DHT_MIN_TABLE_NODES` | 30000 / 60 | a routing table below the node floor is re-seeded from the bootstrap nodes on that interval; four nodes cannot route a `get_peers` usefully |
| `ENGINE_READ_TIMEOUT_MS` | 13000 | how long one `/play` read waits for pieces before answering a plain 502. Kept under the hub's 15 s warm budget on purpose: a reader still waiting at 13 s has learned nothing from us, and an honest early answer lets the hub re-decide while the copy is warm |
| `ENGINE_FD_BACKOFF_MS` | 10000 | outbound dials pause this long after a peer dies over EMFILE/ENFILE, so a descriptor shortage on the process does not turn into an engine that can answer the hub with nothing |
| `BE_VERBOSE` | off | per-peer wire trace (`WIRE IN/OUT`, `HS PEER`, `EXT IN/OUT`, `META IN`, `PEER GONE`). Readable for one connection at a time, not for a 55-peer swarm |

## Protocol coverage

Implemented: BEP 3 (wire protocol, choke/interested/bitfield, strict MSB bit order), BEP 5 DHT (bootstrap,
routing-table maintenance, `get_peers`/`announce`, `node_id` lookups for bare-hash magnets), BEP 9 + BEP 10
(extension handshake and `ut_metadata`, so a magnet gets metadata without any torrent file — `total_size` is
optional in the extended handshake, so piece 0 is requested blind and the size is learned from the reply), BEP 6
fast extension (advertised, ALLOWED_FAST and REJECT handled), BEP 15 UDP
trackers, HTTP/HTTPS trackers with compact peer lists, BEP 19 web seeds (GET with `Range`, per-file spans for
multi-file torrents), BEP 23 peer-id convention (`-SE0001-`), BEP 27 private flag (honoured: no DHT, no PEX),
inbound connections on the announced port, piece verification by SHA-1 in `node:crypto`, resume state via a
length-prefixed `bitfield` file beside the data.

Deliberately not implemented: μTP and TLS (TCP only — see measurements), local peer discovery, HTTP
seeding beyond a plain ranged GET, and IPv6 peers/trackers. Each is a documented gap, not an accident: they are
the parts of a full client that a streaming box can lose without losing playback, and adding them would have
delayed everything else.

One protocol choice departs from the letter of BEP 3 on purpose: REQUEST frames are sent even while the peer has
us choked. A strict reading — ask only after UNCHOKE, or only with BEP 6's fast extension — measured **zero bytes
in 30 s** on Debian netinst with 19 peers connected, because those peers hold a fresh leecher choked until an
optimistic-unchoke timer of 30-60 s fires, which is past the hub's play budget. Asking anyway costs a REJECT
frame or one closed connection, both of which rotate the pool in seconds instead of ending the play at 502.
`ENGINE_MAX_REJECTS_WHILE_CHOKED` stops asking the minority of peers that genuinely mind.

## What was measured

Measured on this machine on 2026-11-15 with `node scripts/check-builtin-engine.mjs` (engine started by the
script itself on an ephemeral port, cache in `/tmp`, home connection behind NAT, no port forwarding reached).

Debian 13.7 amd64 netinst — `7acf8fb590b2060dd9c3146ef770169d593433b0`, 792,723,456 B, 3024 pieces of 256 KiB,
single file, one HTTP tracker (`bttracker.debian.org:6969`) which answers with 100 peers and 0-92 seeders per
run:

| quantity | run A | run B | run C |
| --- | --- | --- | --- |
| time to metadata (magnet → file list) | 3.5 s | 4.0 s | 5.0 s |
| first byte at offset 0, cold | 6.8 s | 8.0 s | 12.2 s |
| the whole 1 MiB window at offset 0 | 10.9 s → 0.8 Mbps | 10.9 s → 0.8 Mbps | 13.2 s → 0.6 Mbps |
| pieces fetched after that read | 4, all adjacent to the head | 9, all adjacent to the head | 5, all adjacent to the head |
| mid-file seek to 416 MiB, cold | 3.8 s to first byte, then 4.0 MB in 5.7 s → 5.9 Mbps | **no answer inside the 30 s read budget then in force**, copy still healthy at 36 peers | 5.9 s to first byte, then 4.0 MB in 8.6 s → 3.9 Mbps |
| re-read of an already-watched window | 1 MiB in 1 ms | 1 MiB in 1 ms | 1 MiB in 2 ms |
| sustained while a reader kept pulling | 28.8 MB in 46.0 s → **5.0 Mbps** at 46 peers | 67.1 MB in 28.6 s → **18.8 Mbps** at 54 peers | 67.1 MB in 36.5 s → **14.7 Mbps** at 35 peers |

Read the three runs as one distribution, not as progress: what changes between them is which peers the tracker
hands back. Every swarm on this box is reached over outbound TCP only, and the number that decides playback is
how many of the ~50 connected peers both hold the pieces around the play head *and* answer a request from an
unknown client that has uploaded nothing. Where that goes right the engine sustains 5-19 Mbps, which is well
above any stream the hub serves; where it goes wrong the viewer waits 30 s and gets a 502, which is the honest
failure the check script reports rather than a smoothed average.

Run C is measured against what is committed now: the per-read budget moved from 30 s to 13 s so that a read
which cannot be served answers before the hub's 15 s warm budget expires, instead of leaving the hub sitting on
an open socket with nothing to conclude from.

For comparison, upstream TorrServer on the same machine reading the same 1 MiB head window of a 3,340-seeder
1.65 GB copy took 11.2 s (0.7 Mbps). The builtin engine's cold head read of 8.0 s to first byte / 10.9 s for the
whole window is the same order, so the engine is not the reason a press would feel slow; the reason is that no
engine gets many useful peers in the first ten seconds on a NATed link. What the builtin does better is the
second time: already-watched bytes come off the disk cache in 1 ms, so a rewind or a re-play is instant, and a
torrent whose pieces are cached never touches the network again.

Two swarms measured and reported as failures, because they were:

* Debian 13.7 amd64 DVD-1 (`793a0e3d7ac2…`, 3.99 GB): metadata in 3.0 s, up to 55 connections, but only 2-5 of
  them ever sent a bitfield and none held the pieces at the play head — 1,206 requests produced 1,174 REJECT
  frames and 0 bytes, so `/play` returned 502 after the 30 s read budget. Tracker-side seed counts for this hash
  were 8-21 across six trackers. Thin-and-partial from this vantage point, not a wire bug: the same code path
  served netinst minutes earlier on the same process.
* A torrentio 4K copy (`c3da9a3dc2ce…`) announced with **no** `tr=` at all: 0 peers found in 45 s, and the DHT
  lookups all came back `peers= nodes_contacted=4 table=4 why=no nodes`. That was first written up as "this box's
  DHT is too small", which was wrong twice over. The routing table was fine once it was seeded properly, and the
  failures were our own malformed question: `get_peers` was sent with the argument named `target`, which belongs
  to `find_node`, so every node answered `missing 'info_hash' key`. After that one-key fix the same lookup on
  the same box logged `peers=104 nodes_contacted=55 table=56 why=enough` and the engine reported
  `announced: 6, errors: 0, nodes: 58`. The DHT was never the weak part here; the query was.

Two more measurements, about peer supply rather than throughput, because they decide whether a movie copy plays at all on this machine:

A YTS 1080p copy (`c3da9a3dc2ce…`, 7,414,303,935 B, 1,768 pieces of 4 MiB) arriving as a bare magnet. Metadata resolved in 11.7 s and the announce named 120 addresses. Connecting outbound to them: **8 attempted, 0 TCP connections established** — every one is a home endpoint reachable only inbound, and this box has no port mapping and no μTP. Inbound did arrive (9 handshakes completed inside 40 s), so the copy is not hopeless, but not soon enough for a 1 MiB head read inside the budget: `PLAY DONE … bytes=0 mbps=0.0`, answered 502. The same probe against Debian's tracker gave 5 TCP connections and 2 completed handshakes out of 8 attempts, and that is the path sustaining 15-22 Mbps.

The tracker half of that was a bug, now fixed: `udp://tracker.opentrackr.org:1337` answers with correct counters (`seeds=97 leechers=741`) and **zero peer records**, while `http://the same host` returns 120 peers for the same hash in the same minute. An engine that trusts the UDP answer alone pins a live 97-seeder copy at zero peers, so a clean-but-empty UDP announce is re-asked over HTTP once and opentrackr's HTTP form joined the injected default list.

Injection itself is scoped, because adding strangers to a torrent that already has a working tracker costs more than it pays: every announce's addresses compete for the same 55-slot connection pool, and aggregators answer mostly with NAT'd endpoints we cannot dial. On Debian's netinst copy, letting opentrackr in beside Debian's own tracker filled all 55 slots with sockets that never completed a handshake, and the head read went from 1.5 s to no bytes at all. A torrent that names its own tracker therefore keeps to it, and the public list is added only when that swarm leaves it starved (`peers` below `ENGINE_MIN_PEERS_STABLE`), exactly once per torrent.

Two crashes took the whole engine down and looked from outside like "the engine is unreachable", which is how they were first misread as network problems: an idled torrent announced `stopped` *after* its swarm had already been destroyed, reading transfer counters off `null` inside a timer; and a DHT watch handle's `stop()` was a method shorthand, so `this.lookups` was the handle rather than the DHT. Both are dead on arrival only when a torrent goes idle, i.e. about two minutes after the last reader closed — which is also why they showed up as a SIGTERM whose `signal=null` the hub noticed much later than it should have. All three teardown dereferences — the counters, the watch handle, and a tracker or DHT answer arriving after the swarm is gone — are guarded, and all now have socket-free regressions next to the tick test, because no gate that needs a live swarm can see them.

A fourth took the engine down in the middle of a hub press and was not a teardown bug at all: the compact-peer parser looped while `i + 5 < buf.length + 1`, which admits a record start with four bytes left, so `readUInt16BE(i + 4)` read past the end and threw inside a dgram callback. The stack named `offset must be >= 0 and <= 3. Received 4`; every remaining copy of the pressed title then failed as `engine not answering … ECONNREFUSED`, because there was no process left. A tracker answering one record short is normal under load, so both parsers (tracker announce and DHT `get_peers`, which carried the same off-by-one) now take whole records only, the UDP reply handler answers `{error}` from a `try`, and 54 offline arms feed every truncation length from 0 to 25 bytes through both. Offline suite: **167/167 with no network**.

### The pre-roll, measured as an A/B

The question was whether a torrent that has metadata but no verified pieces should pull the head of the file on its
own, before anyone presses play. Same torrent (Debian netinst `7acf8fb590b2…`, 792,723,456 B, 3,024 × 262,144 B
pieces), fresh cache each arm, minutes apart on one evening's swarm, nobody watching for the first 80 s:

| arm | pulled while unattended | then the first press |
| --- | --- | --- |
| `ENGINE_BACKGROUND_MB=0` | nothing (`wanted=0`, no requests in flight) | **502 after the full 13.0 s read budget** |
| `ENGINE_BACKGROUND_MB=64` (default) | `wanted=256` pieces from t=20 s; verified pieces 82 = 20.5 MB at t=60 s, 189 = 47.3 MB at t=80 s, download rate peaking at 7,090,947 B/s | **206 for `bytes=0-1048576` with first byte in 2.1 ms** |

Both arms carry the same swarm counters, so the difference is the pre-roll and not the peers: `peers=31-54,
attempted=127-350, hsOk=29-113, bad=12-15, silences=73-206`. The 64 MB budget is what makes this safe on a movie:
the same rule expressed as 512 pieces would have meant 2 GB on a 4 MiB-piece YTS copy.

### Hub mode with the built-in engine forced, on a NATed home link

`GATEWAY=http TORR_URL=http://127.0.0.1:8199`, no TorrServer in the picture, hub on 8795, pressing
`imdb:tt7526136` profile 1000 (torrentio copies, several GB each):

* **Metadata does arrive from a cold engine on this link**: `META OK ms=15739`, `ms=16027`, `ms=22652`,
  `ms=28024` for four different copies, with DHT contributing (`DHT LOOKUP … peers=100 nodes_contacted=24
  table=214 why=enough`). The earlier device-side report of `metadata did not arrive … waited=4894ms
  trackers=0/8 peers=0 seeds=0` was measuring a wait four times shorter than metadata actually needs here, over
  an announce list that named no tracker at all — not proof that arrival is impossible.
* **Bytes were the failure that night, and the counters say which kind.** One copy was handed to the player
  (`mode=gateway … /play/f13d1f03374…/0`) but every read failed: `HEAD 503 after 45 s` (the hub proxy's own
  ceiling), `SEEK 502 after 13.0 s` (this engine's read budget). At that moment the torrent reported
  `peers=29 attempted=949 hsOk=37 bad=385 silences=156 skipBad=368 withBitfield=5 unchoked=0 reqOut=360
  pieceIn=0 rejected=324`. Read at the time as peer supply, and written up here that way — which was wrong: see
  the next section. The counters were right, the explanation was ours.
* Caveat for anyone reproducing this: this machine already runs a real TorrServer binary on **:8090**
  (process `TorrServe`). With `GATEWAY=auto` the hub adopts whatever answers 8090 and reports
  `engineKind=external`, so "forced builtin" has to name a port nothing else holds. Numbers above were taken
  against `:8199` and attributed by matching the engine's own log lines to the hash the press returned.

### Two protocol defects that only an honest peer can see

Both were invisible to every tool built on our own client, because both directions read the same table. A
hand-driven loopback peer speaking plain BEP 3 now gates them (`honestPeerRoundtrip`).

* **`INTERESTED` and `UNCHOKE` had their message numbers swapped** (we had 1/2, BEP 3 says 1 unchoke,
  2 interested). So our interest reached a real client as an unchoke — tit-for-tat peers never recorded us as
  interesting and left us choked (`unchoked=0` across ~950 handshake attempts); their UNCHOKE arrived as
  "interested", so we kept believing we were choked and never resumed on it; and their INTERESTED arrived as
  UNCHOKE, so we pipelined REQUESTs at peers that still had us choked and collected REJECT frames
  (`rejected=324`, `pieceIn=0`). Only BEP 6 fast-capable peers ever answered, which is exactly what the counter
  set looked like.
* **Every upload threw.** `sendPiece` wrote three UInt32BE fields into a 9-byte header, but BEP 3's piece
  payload is index, begin, then bytes — the length comes from the frame. A peer asking us for a block raised
  `ERR_OUT_OF_RANGE` inside the socket data handler, `uploaded` could only ever read 0, and a client that
  uploads nothing is a client honest peers have no reason to unchoke.

Measured on one machine minutes apart, same Debian netinst magnet, before → after:

| quantity | before | after |
| --- | --- | --- |
| live gate result | 7/14 checks | **10/14 checks** |
| swarm at the sustained sample | peers=51 hsOk=60 unchoked=0 reqOut=0 pieceIn=0 rejected=0 downloaded=0 MiB | peers=23 attempted=279 hsOk=76 **unchoked=12 reqOut=1841 pieceIn=1704 rejected=0 downloaded=78 MiB** |
| sustained while a reader pulled | **0.0 Mbps** | **12.1 Mbps** |
| unattended engine, first 75 s | (pre-roll arm: 47.3 MB verified by t=80 s) | **263.0 MiB verified = 1,052/3,024 pieces, progress 34.8%, ≈28 Mbps**, `badPieces=0`, one connected seeder, `unchoked` 5 at t=5 s and 30 by t=35 s |
| cold head read | 502 at 13.0 s | still 502 at 13.0 s — the first peer bitfield on this swarm arrived at t≈14 s (`withBitfield=3`), and BEP 3 forbids requesting from a peer that has not described itself |

So the transport is not the ceiling: when peers are willing to serve us we now move 12-28 Mbps. The remaining
cold-start problem is *acquisition latency* — nothing can be requested until a peer sends its bitfield, and on a
movie swarm tonight that never happened at all (48 connections, `withBitfield=0`, one unchoked).

Re-running the hub-mode press on current HEAD (fresh engine cache, same title): metadata arrived in
`ms=10195 / 10994 / 51778` with DHT supplying 58-103 addresses; the press handed a URL in 8.4 s; the head read
through the hub proxy answered **206 with first byte in 5 ms** and the re-read in 3 ms (pre-roll had filled the
head window); the far seek to 356 MB answered 502 at 13.0 s for that copy — labelled by its own counters,
`peers=48 unchoked=1 withBitfield=0 reqOut=0 pieceIn=0 downloaded=22 MiB`. A Range-less GET, which is what
media3 sends before it knows the file length, answers 200 direct and 206 through the proxy, streaming from
byte 0 — no 416 in either path.

### BEP 11 peer exchange: built, gated, and left switched off

PEX (`hub/engines/builtin/pex.js`, wired through the BEP 10 extension handshake) looked like the answer to the
acquisition problem above — the swarm case where 48 connections produced `withBitfield=0`, so nothing was
requestable and a read died at 13.0 s with `reqOut=0`. It is now implemented, negotiated per peer, refused on
private swarms (BEP 27), capped at BEP 11's 50 added peers per message, sent no more than once a minute, and its
decoders survive truncated and mistyped dictionaries (a class of crash that took this engine down twice).

It ships **off** (`ENGINE_PEX=on` to try it), because the measurement did not support it. Four 80-second samples,
engine-direct, fresh cache each arm, `found_pex` = net-new peers actually queued from PEX:

| swarm | arm | verified at t=80 s | `found_pex` | `found_tracker` / `found_dht` | candidate queue |
| --- | --- | --- | --- | --- | --- |
| Debian netinst | PEX off | 150.3 MiB (601/3,024 pieces) | 0 | 293 / 110 | 27 left |
| Debian netinst | PEX on | 106.5 MiB (426/3,024) | 0 | 298 / 51 | 39 left |
| YTS movie (4 MiB pieces) | PEX on, `dropped` honoured | 0.0 MiB | 0 | 196 / 35 | empty by t=40 s; pool decayed 54 → 2 |
| YTS movie | PEX off vs on, `dropped` advisory | 48.0 vs 68.0 MiB | 0 both | 345 / 90 vs 356 / 93 | both refilled by the tracker re-announce |

What that says: **not one address PEX offered was new.** Trackers and DHT were already handing 200-360 addresses
per announce, and the queue ran dry on its own long before discovery was the limit — the bottleneck is that most
of those endpoints are un-dialable home addresses (measured earlier: 0 of 8 outbound connects succeeded), not
that we do not know enough of them. Honouring BEP 11's `dropped` list actively hurt: it retired links another
client believed were dead, thinning the pool from 54 to 2 inside a minute while the same torrent moved 72 MiB
without that behaviour, so `dropped` is now parsed and counted (`pexDroppedSeen`) but never kills a connection;
our own idle window and handshake strikes decide that.

Offline coverage for all of this is in the per-PR suite: encoding keeps only valid IPv4 pairs, a message never
offers more than 50 peers, eight malformed dictionaries are survivable, a loopback peer that advertises `ut_pex`
sees us advertise it on our side too (`m={"ht":1,"ut_metadata":2,"ut_pex":3}`), we send on *their* negotiated id
and read theirs on ours, inbound answers land in the candidate queue as `src=pex`, `dropped` is understood but
non-destructive, and a private swarm neither sends nor accepts. The suite also pins the shipped default off, with
the table above as its justification. **183 → 205 → 222 checks** across this turn's three commits.

If μTP lands, PEX becomes worth re-measuring: μTP changes reachability, which is the axis these numbers say we
are actually short on.

### Counters that survive their own connections

`reqOut` and `pieceIn` are sums over the connections alive at the instant of the poll. On a scanner-heavy swarm
that is a misleading instrument: two consecutive live samples printed `reqOut=0 pieceIn=0` while the same torrent
had already moved 27-33 MiB, because every peer that had done the requesting had been replaced between samples.
The swarm now keeps monotone totals beside them — `requestsSent`, `blocksReceived`, `rejectsSeen` — declared to
zero in the constructor so the published shape never depends on which events have fired yet (same reasoning for
the PEX counters, which ship switched off). Peerwire gained one notification line so REJECT reaches the swarm
instead of dying with the connection. Measured with the new labels: `sent=270 got=43 rej=0 reqOut=0 pieceIn=0`.

Four of these fields are now a cross-repo contract: `peers`, `unchoked`, `reqOut`, `pieceIn` are what
`gateway.prepare` reads to decide whether a press gets one longer wait (`GATEWAY_WARM_EXTEND_MS`, landed as
`7811c6f`), and `scripts/fake-torrent-engine.mjs` publishes the identical names. The suite asserts them through
`Torrent.record()` — the object the hub actually polls — not merely `Swarm.health()`, so a rename cannot pass
every internal test and still starve the readiness rule at a viewer's press.

### How the live half of this is gated

The socket-free suite (`scripts/check-builtin-engine-offline.mjs`, 222 checks, loopback sockets only — no internet, no time-of-day luck) is the per-PR gate: it is
deterministic, needs no network, and covers the parser, teardown, budget and routing regressions that a live run
cannot see. `scripts/check-builtin-engine.mjs` is opt-in (`LIVE_SWARM=1`) and is deliberately **not** in the
per-PR gate, because an evening swarm on this box degrades by an order of magnitude hour over hour — one run
served the head in 1.7 ms, another pressed the same title four times and got `bytes=0 mbps=0.0` each time. Its
numbers go into this plan only after **two consecutive passes**, and each entry names the swarm it was measured
against (`peers / attempted / hsOk / bad / silences`), so a figure can never be read as an engine property when it
is a property of who answered the announce that hour. The remaining transport win is μTP (BEP 52 data channel over UDP; BEP 15 is the tracker protocol — named here
  because the two are easy to confuse);
naming it here is not scheduling it.

## Known limits, stated plainly

* Throughput is bounded by peers this engine can reach: TCP only, no μTP (PEX is built but switched off, with
  the measurement in the section below), and inbound connections only
  on a port the operator can forward. On a residential connection behind NAT without forwarding, expect to rely
  on outbound dials plus DHT.
* One torrent's download rate is capped at 2.62 MB/s soft / 3.67 MB/s hard by default, shared across live
  torrents at the hard cap. That is ~21–29 Mbps, far above any stream the hub serves, and it exists so three
  concurrent copies cannot saturate a home link.
* **Torrentio-style movie copies are supply-bound, not throughput-bound.** Their peers are NAT'd endpoints that cannot be dialled (measured: 0 of 8 outbound connects succeeded on a 97-seeder swarm). Without μTP (BEP 52) or a port mapping this engine can only use peers that reach it first, so on a home router with no forwarding a first frame arrives when inbound connections do, which can be longer than a viewer waits.
* The unattended pre-roll is bounded in bytes (`ENGINE_BACKGROUND_MB`, default 64 MB), which converts to a
  different number of pieces per copy — 256 on Debian's ISO, 16 on a 4 MiB-piece movie. It is a head window, not
  a prefetch of the film: a torrent nobody has pressed play on stops asking once that budget is held. A pre-roll
  that never finds a peer costs nothing beyond the announces it already made.
* Cold seeks are the weak point, not cold starts: the head of a file benefits from every peer in the swarm
  wanting the same early pieces, while a seek to 416 MiB needs peers that hold *that* region and have not already
  filled their upload slots. Measured 3.8 s in one run and 30 s timeout in another with 36 peers connected. A
  hub-side pre-roll that starts fetching at press time (which the hub does) narrows but does not close this.
* A torrent whose trackers are all dead and which is absent from the DHT cannot be started; the engine says so
  in `stat_string` rather than hanging. Bare-hash magnets depend on DHT, which is why BEP 5 is not optional.
* Cache eviction is per-torrent (whole `.data` files), never piecewise, because a half-file has no value for
  resume.
