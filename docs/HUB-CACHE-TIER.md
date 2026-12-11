# HUB-CACHE-TIER — the household hub as the debrid-style cache owner

Wave: uix-wave-1 · Owner: debridge · Status: recon + smallest honest slice implemented
Branch: codex/release-p81 · Date: 2026-12-11

Product mandate (user, verbatim intent): the household hub already exists, so the hub itself should do
debrid-style work for everyone — whoever can afford a paid service pays that service; whoever cannot
gets the same benefit for free from our solution. Standalone (no-hub) boxes must degrade gracefully.

Two tiers, one code path:

- **TIER-F (free, default):** hub-side self-cache. Repeat viewing of the same title is served from the
  hub's own disk, instant and swarm-independent, with bounded memory and bounded disk.
- **TIER-P (optional paid):** a debrid account connector. If the owner supplies credentials, the hub
  prefers cached/account sources for eligible titles; with no account, everything falls back to TIER-F
  with zero loss of honesty.

---

## 1. RECON — what already exists (read-only findings)

### 1.1 Hub debrid plumbing (substantial; reused, not reinvented)

- `hub/core/debrid.js` — the connector core: provider registry (`PROVIDERS`), `config()` reading the
  owner settings document (`settings.get().debrid`), `enabled()` / `ready()` gates, a resolve cache with
  TTL and negative-cache, `resolve()` that never throws, `status()` / `check()` for the UI, token
  redaction in logs.
- `hub/core/debrid/real-debrid.js` — one shipped adapter (generic: "one popular premium link service");
  adding another provider means one more file under `hub/core/debrid/` registered in the same registry.
- `hub/core/settings.js` — debrid defaults and env bootstrap: `DEBRID_ENABLED=1`, `DEBRID_PROVIDER`,
  `DEBRID_TOKEN` fill the owner settings when unset (around L395-410). Token is write-only outward:
  `redactSettings()` replaces it with `tokenSet: true/false` for browsers (around L471-486); PUT merging
  keeps a previously-stored token when the payload sends an empty one (around L488-495).
- `hub/index.js` — the play path already spends a debrid round trip **before** the swarm: `tryDebrid()`
  (around L5049) runs when `debrid.ready()` and the candidate is not an exact-episode match; magnets and
  hoster links become ordinary HTTP and skip the swarm entirely (around L5234-5243). Without gateway or
  account, torrent copies get an honest refusal explaining both missing capabilities (around L5510-5533,
  L6131-6170). A debrid answer marks `out.debrid`, flips status to `available`, and gets its own
  source-sheet line (around L7273-7339). Settings/status surfaces expose `debrid.status()` (L430, L1781,
  L8049-8154) and capabilities advertise `caps.debrid = true` only when ready (L481-482).
- Native app `app/src/main/java/com/scenix/tv/DebridActivity.kt` — a settings screen with provider
  picker, on/off switch, and a write-only token field; the TV never reads the token back, exactly like
  the web page. No hub-side change was needed for it.

**Conclusion:** TIER-P's connector is already ~90% built. What is missing versus the mandate is only the
credential-source convenience described in §3.3 (a file-based key), not new plumbing.

### 1.2 Segment cache today (`hub/core/segcache.js`, `hub/index.js`)

- One session per play token; chunks 1-2 MiB written `<n>.part` → sha256-checked → `<n>.ok`; manifest
  per session; disk total capped (`SEGCACHE_MAX_MB`, default 2 GiB) with LRU eviction of finished
  sessions; orphan `.part` pruning; idle release (`SEGCACHE_IDLE_MS`); floor/stall economics
  (`SEGCACHE_FLOOR_MBPS`, `SEGCACHE_DEMOTE_MS`, `SEGCACHE_STALL_KIBPS`); `floorVerdict()` is pure and
  shared with the gates.
- `hub/index.js` wires it lazily: `segcache()` factory (~L2250) and the `/buffer/:tok` route (~L2334)
  where the packet cache answers first and the cushion catches everything it cannot name.
- **The gap:** sessions are keyed by the press token, and every press mints a fresh token. A second
  viewing of the same title starts cold even though the box already holds every byte. Nothing persists
  across tokens or across restarts for repeat viewing. That gap is what TIER-F closes.

### 1.3 Credentials today

- No `data/keys.json` exists anywhere in the repo (glob confirmed). Today the only credential sources
  are env vars (`DEBRID_*`) and the owner settings document. The settings document is a hub-wide owner
  file, not a per-secret file with restricted permissions; that is the honest weakness the mandate's
  `keys.json` idea addresses (§3.3).

---

## 2. TIER-F design — free, default, implemented in this wave

### 2.1 What gets cached

Finished chunks, keyed by **content identity**, in a pool shared across sessions and restarts:

- Engine seats (torrent-family): key `h:<infoHash>:<fileId>`. An info hash names content, so the key is
  honest by construction — two different films never collide.
- Plain http seats: key `u:<sha256(url spine)[:32]>` where the spine strips query and fragment, because
  a signed query dies with the press while the path names the file. Trust model is unchanged: the bytes
  are whatever the original source vouched for; the pool adds locality, not authority.
- Size agreement is required before seeding: the pool entry's recorded `fileSize` and `chunkBytes` must
  match the new session, otherwise the pool simply misses.

### 2.2 Budgets (env knobs; unset = today's behaviour, byte for byte)

| Knob | Default | Meaning |
| --- | --- | --- |
| `SEGCACHE_RECALL` | unset (off) | Enables the pool. Off ⇒ no pool directory, no code path entered. |
| `SEGCACHE_STORE_MAX_MB` | 1024 | Total pool bytes on disk; only consulted when recall is on. |
| `SEGCACHE_MEM_CHUNKS` | 12 | Read-through memory cap per session (former hardcoded constant). |
| existing `SEGCACHE_MAX_MB`, `SEGCACHE_IDLE_MS`, `SEGCACHE_FLOOR_MBPS`, … | unchanged | Session-local disk cap and economics. |

Proof obligation met: with all knobs unset, `scripts/check-segcache.js`, `check-segcache-unit.js`,
`check-play-startup-cost.js`, `check-cold-copy-wait.js` all pass unchanged (§5).

### 2.3 Eviction, durability, standalone caps

- Pool eviction: least-recently-**accessed** entry goes first once the cap is exceeded (to 90%), and an
  entry a live session is seeding from is pinned and skipped until release — eviction can never pull
  bytes out from under a reader mid-film.
- Durability: every chunk is `<n>.part` → rename `<n>.ok`; a boot census recounts bytes from the
  filesystem, so counters never lie about what disk holds. A crash costs at most the newest chunk.
- Standalone/small boxes: lower `SEGCACHE_STORE_MAX_MB` and `SEGCACHE_MEM_CHUNKS` shrink both budgets;
  nothing grows unboundedly. With recall off (the default), a standalone box behaves exactly as before.
- Degradation honesty: a pool miss is silent — the session keeps its own directory and the swarm keeps
  working. The pool never converts a playable film into a failure.

### 2.4 Privacy

Persisted material: content keys, chunk indexes, byte lengths, sha256 digests, timestamps. No viewer
identity, no titles, no history beyond "these bytes exist". The http-seat key reveals the URL spine
(host+path), which is inherent to serving the file; query-string secrets (tokens, signatures) are not
persisted.

### 2.5 Quality/cost-gate policy stays intact

- The floor verdict is untouched (`floorVerdict`, `SEGCACHE_FLOOR_MBPS`, demote/stall economics).
- Degraded stamping rides the same `annotation`/`quality` freeze: a recalled chunk changes WHO carries
  bytes, never WHAT is promised — the quality invariant of segcache is orthogonal to the pool.
- Seeding honesty: the pool reports `from: 'recall'` records and `stats.recalledChunks`; the stats line
  says plainly how many chunks arrived from the pool, so an operator can see the cache earning its keep.
- A pool entry sealed at a different chunk size or a different file size is refused, never guessed.

---

## 3. TIER-P design — optional paid account (documented; hook point precise)

### 3.1 Connector shape (exists)

One provider module under `hub/core/debrid/` registered in `hub/core/debrid.js`'s registry; the hub
calls `resolve()` for eligible candidates before the swarm. TIER-P needs no new connector code — only
credentials policy.

### 3.2 Eligibility rules (exist, summarized from `hub/index.js`)

- Spend a round trip only when `debrid.ready()` (enabled + known provider + token).
- Never for exact-episode matches that already resolve cleanly; prefer account sources for magnets and
  hoster links; on mismatch, refuse honestly (`fileLooksLikeTitle`) rather than lie about the title.
- Without an account: identical behaviour to today, minus account speedups — free tier unaffected.

### 3.3 Credential storage — proposed `data/keys.json` (NOT implemented this wave; hook point)

Proposed shape (host-box only, `chmod 600`, gitignored, never committed):

```json
{ "debrid": { "provider": "<provider-id>", "token": "<secret>" } }
```

Precise hook point for a future slice (both files are outside this wave's write scope):

1. `hub/core/settings.js` env-bootstrap block (~L395-410, where `DEBRID_ENABLED/PROVIDER/TOKEN` fill
   unset settings): add a one-time read of `data/keys.json` at the same layer, applying it only where
   env and stored settings are both absent. Precedence: env > stored settings > keys.json.
2. `hub/core/debrid.js` `config()` (L188-197) needs no change — it already reads the merged settings
   document, so a loader in settings.js lights up `ready()`, `status()`, the web settings surface and
   `DebridActivity.kt` simultaneously.
3. Permissions: on Unix create with mode `0o600` and refuse to widen; on Windows the file lives inside
   the hub data dir which is already owner-scoped. The token remains write-only outward (`redactSettings`).

Cost assessment: the hook is cheap (~30 lines in settings.js), but settings.js is owned by another wave
scope here, so this wave documents it precisely instead of touching it.

### 3.4 Cost-gate interaction

Tier-P changes only WHERE bytes come from (account-hosted HTTP vs swarm). Floor economics, degraded
annotation and the warming bargain are evaluated downstream of source choice and are unaffected. The
free tier never pays for the paid tier's absence, and the paid tier never masks a poor swarm: both run
through the same segcache/cushion path.

---

## 4. Implemented vs documented-for-later

Implemented now:
- `hub/core/segstore.js` (new): bounded, content-addressed, restart-surviving segment pool with LRU
  eviction, pin protection, boot census. Pure node, no npm.
- `hub/core/segcache.js`: recall integration behind `SEGCACHE_RECALL` (default off); `SEGCACHE_MEM_CHUNKS`
  memory-cap knob (default = former constant); stats/reporting additions (`recalledChunks`).
- `hub/index.js`: one additive log line stating which regime the boot is in (no behaviour change).
- `hub/test/segstore-recall.test.mjs`: deterministic unit test (store units + integration + default-off).

Documented for later:
- `data/keys.json` loader in `hub/core/settings.js` (§3.3) — hook point precise, file out of scope.
- Additional provider adapters under `hub/core/debrid/` (registry pattern exists).
- Optional: seeding the pool from an explicit "prepare this title" press (would need a title-level key
  agreed between discovery and play; the content-key scheme already supports it).

## 5. Gate tails (verbatim, 2026-12-11)

```
SEG CACHE GATE OK
PLAY STARTUP COST GATE OK
COLD COPY WAIT GATE OK — 12 engine calls, warming press retried, file list played, dead copy still refused
SEGCACHE UNIT OK
SEGSTORE RECALL TEST OK
```

Residual risks:
- An http-seat URL spine can in principle name different bytes over time (rare; size agreement narrows
  it further but cannot exclude it). Mitigation option for later: seal pool entries with the source's
  own etag/last-modified when present.
- Pool eviction mid-seed is prevented by pinning; a process kill between pin and write is covered by
  the boot census, worst case one chunk refetches.
- `SEGCACHE_RECALL` doubles chunk write cost (local + pool) by design; documented, capped, opt-in.