'use strict';
/*
 * core/segcache.js - the packet system: a play session that survives losing its copy.
 *
 * WHY this exists, in this hub's own measured words:
 *
 *   POST /app/v1/play imdb:tt43681696 -> 503 warming after 7.7 s, with tried[] reading
 *   "cushion carried 0.0 Mbps over 4080ms against ~8.0", "timed 0.0 Mbps 51s ago",
 *   three "HTTP 403" and "no answer in 5000ms".
 *
 * The picker ranks every copy of a title and then binds the stream to ONE of them for the whole
 * film. A copy that stalls mid-stream therefore stalls the viewer: one reader at the head of one
 * swarm has nothing to fall back on, and the screen shows buffering or a hung spinner. The fix is
 * not a better copy - it is redundancy underneath the copy. The pattern a music service proved at
 * household scale: break the stream into small packets, fetch each packet from several sources at
 * once, checksum every packet, and let the screen read one contiguous stream while the sources
 * argue about who delivers it.
 *
 *   - One session per play token: the ranked candidate list the press already produced, a write
 *     cursor, and a chunk table. Chunks are 1-2 MiB, written under data/segcache/<token>/<n>.part
 *     and renamed <n>.ok only after their sha256 matches - a chunk is either whole or not there.
 *   - The sequential reader serves bytes from cached chunks ONLY and is prefetched 30-60 s ahead,
 *     so a copy that pauses for six seconds is invisible: the screen eats the cushion.
 *   - Outstanding chunks are requested from several candidates at once, round-robin by deficit;
 *     the first arrival wins the chunk and the losers' partials are dropped or resumed later.
 *     Losing a copy never loses a chunk, because the chunk was never only theirs.
 *   - Stall recovery: when the preferred copy yields under the floor for four seconds, its
 *     outstanding chunks move to the next candidate without the reader noticing; the staller is
 *     demoted for a TTL so it is not promoted again mid-film.
 *   - QUALITY INVARIANT: the promise the press made (resolution, band, grade, degraded annotation)
 *     is frozen at session open and never rewritten by a switch. A refill only ever comes from
 *     another copy inside the ranked list the press itself ordered. The hub ranked those seats
 *     inside the quality envelope the viewer asked for, so crossing between them changes WHO
 *     carries a packet, never WHAT the viewer is promised. The assumption this rests on: the
 *     ranked seats are interchangeable substitutes for the same title content, and the per-chunk
 *     checksum is what makes stitching across copies seamless.
 *
 * The floor: a copy carrying 0.5 Mbps (SEGCACHE_FLOOR_MBPS) still plays a film; one carrying less
 * for four seconds is a stall, not a source. The stall threshold defaults to the floor in KiB/s so
 * the two numbers cannot drift apart: demotion begins exactly where "good enough to keep watching"
 * ends. When every copy is under the floor and nothing flows, the reader gets the same `warming`
 * bargain the cushion answers - a clean 503, never a torn chunk.
 *
 * Bounds, because disk is not free either:
 *   - total disk capped (default 2 GiB, SEGCACHE_MAX_MB); least-recently-used finished sessions
 *     evicted first, released sessions' directories reaped after a grace window;
 *   - .part orphans older than an hour pruned at boot and hourly;
 *   - idle sessions released after SEGCACHE_IDLE_MS; their directories stay resumable until the
 *     same LRU reclaims them.
 *
 * No npm: http/https/fs/crypto from Node. Nothing here throws into a request path: a session that
 * cannot be filled answers the warming bargain with the counts that prove it. Every number comes
 * from the environment or from the caller - no household constants live in this file.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const segstore = require('./segstore');
const hostrep = require('./hostrep');

const MB = 1024 * 1024;

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Single-range only. The cushion (core/readahead.js) answers everything else, so this parser is
// allowed to decline: `multiple` and a bare `null` both mean "not mine to answer".
function parseRangeHeader(header) {
  const s = String(header == null ? '' : header);
  if (!s) return null;
  if (!/^bytes=/i.test(s)) return null;
  const parts = s.slice(6).split(',').map((x) => x.trim()).filter(Boolean);
  if (parts.length !== 1) return { multiple: true };
  const m = /^(\d*)-(\d*)$/.exec(parts[0]);
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[2] === '') return { begin: Number(m[1]), end: null, ranged: true };
  if (m[1] === '') return { suffix: Number(m[2]), ranged: true };
  return { begin: Number(m[1]), end: Number(m[2]), ranged: true };
}

function bufLen(a) {
  let t = 0;
  for (const d of a.buf) t += d.length;
  return t;
}

function createSegCache(opts) {
  opts = opts || {};
  const log = typeof opts.log === 'function' ? opts.log : function () {};
  const engineUrlOf = typeof opts.engineUrl === 'function' ? opts.engineUrl : null;
  const onWatched = typeof opts.onWatched === 'function' ? opts.onWatched : null;
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

  const cfg = {
    dir: opts.dir || path.join(__dirname, '..', 'data', 'segcache'),
    maxBytes: num(process.env.SEGCACHE_MAX_MB, num(opts.maxMb, 2048)) * MB,
    chunkBytes: Math.max(256 * 1024, Math.round(num(process.env.SEGCACHE_CHUNK_MB, num(opts.chunkMb, 1.5)) * MB)),
    prefetchSec: num(process.env.SEGCACHE_PREFETCH_SEC, num(opts.prefetchSec, 45)),
    floorMbps: num(process.env.SEGCACHE_FLOOR_MBPS, num(opts.floorMbps, 0.5)),
    // build 96 defaults: thirty seconds of patience per dead stream read as "the app froze" on every
    // surface at once. Twelve still forgives a slow swarm handshake; eight seconds of silence from a
    // hoster is already an answer, and a quarter minute of holding head bytes delays first frame for
    // nothing the cushion has not earned back yet. These are code defaults now so a supervisor restart
    // (watchdog included) cannot silently restore the old slowness.
    stallWindowMs: num(process.env.SEGCACHE_STALL_WINDOW_MS, num(opts.stallWindowMs, 4000)),
    demoteMs: num(process.env.SEGCACHE_DEMOTE_MS, num(opts.demoteMs, 12000)),
    warmGraceMs: num(process.env.SEGCACHE_WARM_GRACE_MS, num(opts.warmGraceMs, 10000)),
    bodyWaitMs: num(process.env.SEGCACHE_BODY_WAIT_MS, num(opts.bodyWaitMs, 15000)),
    partOrphanMs: num(process.env.SEGCACHE_PART_ORPHAN_MS, num(opts.partOrphanMs, 3600000)),
    // A session directory nobody owns any more is garbage, but a directory a session is still
    // writing has not reached the maps yet. The grace window reaps only dirs untouched this long,
    // so a slow first chunk or a press landing inside a sweep is never reaped out from under it.
    orphanGraceMs: num(process.env.SEGCACHE_ORPHAN_GRACE_MS, num(opts.orphanGraceMs, 6 * 3600e3)),
    idleMs: num(process.env.SEGCACHE_IDLE_MS, num(opts.idleMs, 1800000)),
    // A session minted for a press has no reader attached yet: the screen spends its first seconds
    // parsing and negotiating, and the remux child only asks for bytes when it starts. Disk-pressure
    // eviction sorts by age and reads "no readers", so a cushion banked moments ago could be freed in
    // the exact gap between the press promising it and the player eating it - measured once as 34 MB
    // released two seconds after a handoff, leaving the next child to open cold on a sick swarm. This
    // guard makes a fresh session unevictable long enough for its reader to arrive; after it lapses
    // the session joins the queue like any other.
    evictGuardMs: num(process.env.SEGCACHE_EVICT_GUARD_MS, num(opts.evictGuardMs, 45000)),
    releaseGraceMs: num(process.env.SEGCACHE_RELEASE_GRACE_MS, num(opts.releaseGraceMs, 60000)),
    retireMs: num(process.env.SEGCACHE_RETIRE_MS, num(opts.retireMs, 600000)),
    ttfbMs: num(process.env.SEGCACHE_TTFB_MS, num(opts.ttfbMs, 8000)),
    fetchIdleMs: num(process.env.SEGCACHE_FETCH_IDLE_MS, num(opts.fetchIdleMs, 45000)),
    maxAlts: Math.min(8, num(process.env.SEGCACHE_MAX_ALTS, num(opts.maxAlts, 4))),
    userAgent: process.env.SEGCACHE_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36',
  };
  // The stall threshold IS the floor, expressed in KiB/s, unless an operator separates them on
  // purpose. One knob deciding "below this, a copy is not worth waiting for" keeps the selection
  // policy and the redundancy policy telling the same story.
  cfg.stallKibPs = num(process.env.SEGCACHE_STALL_KIBPS, num(opts.stallKibPs, cfg.floorMbps * 128));

  // TIER-F recall: a content-addressed segment pool shared across sessions, so a second viewing of
  // the same title is served from this box instead of the swarm. build 96 loop: ON by default — a
  // supervisor restart used to lose an opt-in mid-evening and repeat viewing paid the swarm twice for
  // bytes this box had already fetched; SEGCACHE_RECALL=0 puts the old quiet behaviour back.
  // SEGCACHE_MEM_CHUNKS likewise defaults to the former hardcoded constant, so a standalone box on
  // small hardware can cap its read-through memory.
  cfg.recall = process.env.SEGCACHE_RECALL !== '0' || opts.recall === true;
  cfg.storeMaxBytes = num(process.env.SEGCACHE_STORE_MAX_MB, num(opts.storeMaxMb, 1024)) * MB;
  cfg.memChunks = Math.max(1, Math.round(num(process.env.SEGCACHE_MEM_CHUNKS, num(opts.memChunks, 12))));

  // Resume window, build 97 loop: a press that arrives mid-film used to make the scheduler crawl
  // bottom-up from the cache frontier through every irrelevant chunk below the viewer, so a cold
  // resume starved while the same title opened from zero in seconds. These two knobs define the
  // window fetched FIRST when a session opens knowing where the viewer sits - a couple of chunks of
  // lead for container context, then enough runway ahead that playback never waits on the crawl.
  cfg.resumeBehindChunks = Math.max(0, Math.round(num(process.env.SEGCACHE_RESUME_BEHIND, num(opts.resumeBehind, 2))));
  cfg.resumeAheadChunks = Math.max(1, Math.round(num(process.env.SEGCACHE_RESUME_AHEAD, num(opts.resumeAhead, 24))));

  const PER_CAND_INFLIGHT = 2;
  const GLOBAL_INFLIGHT = 6;
  // Chunks of urgent neighbourhood a reader keeps two copies racing over. Small on purpose: it sizes
  // the race window, not the prefetch horizon. Exposed for measured A/B rounds only.
  const URGENT_AHEAD = Math.max(1, num(process.env.SEGCACHE_URGENT_AHEAD, 2));
  const HEAD_START_CHUNKS = 8; // the ranked-best seat rides first until it has carried this much more
  const MAX_PARTIALS = 6;
  const MANIFEST_FLUSH_MS = 2000;
  const TICK_MS = 500;

  const sessions = new Map();
  const partials = new Map(); // "<copy>#<n>" -> Buffer already streamed for that chunk
  const retired = new Map(); // token -> { dir, bytes, at } directories awaiting reaping
  let diskBytes = 0;
  let stopped = false;
  let orphanSweepAt = Date.now();

  // ---------------------------------------------------------------- boot census

  // Authoritative disk census plus the orphan prune. Runs at boot and hourly: it recounts from the
  // filesystem rather than trusting counters, so a crash between a write and an accounting update
  // cannot inflate the cap forever. Young .part files still count toward the cap - work in
  // progress is debt, not garbage.
  function sweepOrphans() {
    let total = 0;
    let parts = 0;
    let reaped = 0;
    let reapedBytes = 0;
    let entries;
    try { entries = fs.readdirSync(cfg.dir); } catch (e) { return { total: 0, parts: 0, reaped: 0, reapedBytes: 0 }; }
    const now = Date.now();
    // A directory belongs to a live session or one retired and awaiting reap. Anything else is
    // garbage left by a crash, a restart or a kill -9 - but only once it has sat untouched for the
    // grace window, so a session whose directory is written before it reaches the maps, or a slow
    // first chunk, is never reaped out from under it. The recall pool is never touched here.
    const owned = new Set();
    for (const s of sessions.values()) if (s.dir) owned.add(path.basename(s.dir));
    for (const r of retired.values()) if (r.dir) owned.add(path.basename(r.dir));
    for (const name of entries) {
      if (name === 'store') continue;
      const dir = path.join(cfg.dir, name);
      let st;
      try { st = fs.statSync(dir); } catch (e) { continue; }
      if (!st.isDirectory()) continue;
      if (!owned.has(name) && now - st.mtimeMs > cfg.orphanGraceMs) {
        let size = 0;
        let ofiles;
        try { ofiles = fs.readdirSync(dir); } catch (e) { ofiles = []; }
        for (const f of ofiles) {
          try { size += fs.statSync(path.join(dir, f)).size; } catch (e) { /* gone mid-sweep */ }
        }
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          reaped++;
          reapedBytes += size;
          continue;
        } catch (e) { /* next sweep retries */ }
      }
      let files;
      try { files = fs.readdirSync(dir); } catch (e) { continue; }
      for (const f of files) {
        const fp = path.join(dir, f);
        let fst;
        try { fst = fs.statSync(fp); } catch (e) { continue; }
        if (/\.ok$/.test(f)) total += fst.size;
        else if (/\.part$/.test(f)) {
          if (now - fst.mtimeMs > cfg.partOrphanMs) {
            try { fs.unlinkSync(fp); parts++; } catch (e) { /* next sweep */ }
          } else total += fst.size;
        }
      }
    }
    diskBytes = total;
    if (parts || reaped) {
      log('SEGS SWEEP', 'pruned ' + parts + ' orphan parts',
        'reaped ' + reaped + ' orphan dirs (' + (reapedBytes / MB).toFixed(0) + 'MB)',
        'disk=' + (diskBytes / MB).toFixed(0) + 'MB');
    }
    return { total, parts, reaped, reapedBytes };
  }

  try {
    fs.mkdirSync(cfg.dir, { recursive: true });
  } catch (e) {
    throw new Error('segcache dir unusable: ' + e.message);
  }
  sweepOrphans();

  // ---------------------------------------------------------------- recall pool (TIER-F)

  // Created only when the knob is on. A pool that cannot initialise costs recall, never playback:
  // sessions keep their own directories and behave exactly as they did before the knob existed.
  let store = null;
  if (cfg.recall) {
    try {
      store = segstore.createSegStore({
        dir: path.join(cfg.dir, 'store'),
        maxBytes: cfg.storeMaxBytes,
        log: (tag, ...rest) => log(tag, ...rest),
      });
      const st = store.stats();
      log('SEGS STORE READY', 'cap=' + Math.round(cfg.storeMaxBytes / MB) + 'MB',
        'entries=' + st.entries.length, 'bytes=' + (st.bytes / MB).toFixed(1) + 'MB');
    } catch (e) {
      store = null;
      log('SEGS STORE FAIL', e && e.message ? e.message : String(e), 'recall disabled, sessions unaffected');
    }
  }

  // The content identity of a session's preferred copy. An engine seat is content-addressed by its
  // info hash, so its key is honest by construction; an http seat keeps its URL spine (query and
  // fragment stripped, because a signed query dies with the press while the path names the file).
  function contentKeyOf(s) {
    const c = s.candidates[0];
    if (!c) return null;
    if (c.hash != null && c.fileId != null) return 'h:' + c.hash + ':' + c.fileId;
    if (c.url) return 'u:' + sha256Hex(Buffer.from(String(c.url).split('#')[0].split('?')[0])).slice(0, 32);
    return null;
  }

  // Seed a freshly opened session from the pool. The session keeps its own directory for anything it
  // fetches itself; the pool only fills gaps, and a live seed pins its entry so eviction cannot pull
  // bytes out from under a reader mid-film.
  function seedFromStore(s) {
    if (!store || !s.contentKey) return;
    let hit = null;
    try { hit = store.lookup(s.contentKey); } catch (e) { return; }
    if (!hit) return;
    if (hit.chunkBytes !== cfg.chunkBytes) return; // the pool was filled at another chunk size
    // The pool key carries the torrent hash, so within an h: entry the bytes ARE this file and a size
    // disagreement can only be a reporting quirk between listings - tonight one cost a 171-chunk seed
    // over 43 KB (0.009%). Tolerate a fraction of a percent; log every refusal so the next mystery
    // answers itself instead of vanishing into silence.
    const hitSize = Number(hit.fileSize) || 0;
    const tol = Math.max(1048576, Math.round((s.fileSize || hitSize) * 0.005));
    if (s.fileSize != null && hitSize > 0 && Math.abs(hitSize - s.fileSize) > tol) {
      if (!s.recallSkipLogged) {
        s.recallSkipLogged = true;
        log('SEGS RECALL SKIP', s.token.slice(0, 8), 'sizeMismatch pool=' + hitSize + ' sess=' + s.fileSize,
          'key=' + String(s.contentKey).slice(0, 24));
      }
      return;
    }
    if (s.fileSize == null && hitSize > 0) s.fileSize = hitSize;
    /* Containment for http seats whose spine alone names the file: two different files can share host
       and path and differ only in their query, and from the key alone the pool cannot tell them apart.
       Sample three chunks - first, middle and last of what the pool holds - against the digests on
       record; one mismatch means these are somebody else's bytes, so the session treats the entry as
       a miss and fetches its own rather than seeding a wrong film from a lookalike address. */
    const held = [...hit.chunks.keys()].sort((a, b) => a - b);
    if (held.length) {
      const probes = new Set([held[0], held[held.length >> 1], held[held.length - 1]]);
      try {
        for (const n of probes) {
          const rec = hit.chunks.get(n);
          let buf = null;
          try { buf = store.readChunk(s.contentKey, n); } catch (_) { buf = null; }
          if (!buf || !rec || buf.length !== rec.bytes || sha256Hex(buf) !== rec.sha) {
            if (!s.recallSkipLogged) {
              s.recallSkipLogged = true;
              log('SEGS RECALL SKIP', s.token.slice(0, 8), 'probeMismatch chunk=' + n,
                'key=' + String(s.contentKey).slice(0, 24));
            }
            return;
          }
        }
      } catch (_) { /* a probe that itself throws costs nothing but the check */ }
    }
    let seeded = 0;
    for (const ent of hit.chunks) {
      const n = ent[0];
      const cur = s.chunks.get(n);
      if (cur && (cur.state === 'ok' || cur.state === 'eof')) continue;
      s.chunks.set(n, { state: 'ok', sha: ent[1].sha, bytes: ent[1].bytes, from: 'recall', src: 'store', notBefore: 0, attempts: [] });
      seeded++;
    }
    if (!seeded) return;
    s.storeKey = s.contentKey;
    s.storePinned = true;
    try { store.pin(s.contentKey); } catch (e) { /* pinning is best-effort */ }
    s.anyChunk = true;
    s.stats.recalledChunks = seeded;
    if (s.fileSize != null) {
      const total = Math.ceil(s.fileSize / cfg.chunkBytes);
      let allOk = total > 0;
      for (let n = 0; n < total; n++) {
        const rec = s.chunks.get(n);
        if (!rec || rec.state !== 'ok') { allOk = false; break; }
      }
      if (allOk) { s.ended = true; s.endOffset = s.fileSize; }
    }
    log('SEGS RECALL', s.token.slice(0, 8), 'seeded=' + seeded + ' chunks from pool',
      'key=' + String(s.contentKey).slice(0, 24));
  }

  // The chunk a resumed viewer is sitting on, from the press's own position and the film's stated
  // length: average-bitrate arithmetic, the same rule the picker's resumeOffset uses. A few percent
  // off is a few chunks of lead time, never a wrong film - the window around it is what gets fetched
  // first, and the reader corrects against real bytes the moment it starts playing. Null until every
  // input is known; fileSize can arrive after open (a recall seed sets it), so this never caches a
  // premature null as final.
  function resumeTargetChunk(s) {
    if (typeof s.resumeChunk === 'number') {
      // The size a window was anchored to can move after open: a recall seed fills fileSize in late,
      // and listings disagree by fractions of a percent. Re-anchor when it does, so a press near the
      // end of film cannot end up with its window behind a size that has since grown.
      if (s.resumeAnchoredSize === s.fileSize) return s.resumeChunk;
      s.resumeChunk = undefined;
    }
    if (!(s.positionMs > 0) || !(s.durationMs > 0) || !(s.fileSize > 0)) return null;
    const byte = Math.max(0, Math.min(s.fileSize - 1, Math.floor(s.fileSize * (s.positionMs / s.durationMs))));
    const last = Math.max(0, Math.ceil(s.fileSize / cfg.chunkBytes) - 1);
    s.resumeChunk = Math.max(0, Math.min(last, Math.floor(byte / cfg.chunkBytes)));
    s.resumeAnchoredSize = s.fileSize;
    if (!s.resumeLogged || s.reanchorLogged !== s.resumeChunk) {
      const again = !!s.resumeLogged;
      s.resumeLogged = true;
      s.reanchorLogged = s.resumeChunk;
      log('SEGS RESUME WINDOW', s.token.slice(0, 8), 'targetChunk=' + s.resumeChunk,
        'bytes~=' + (s.resumeChunk * cfg.chunkBytes / MB).toFixed(1) + 'MB',
        'window=' + Math.max(0, s.resumeChunk - cfg.resumeBehindChunks) + '..' + (s.resumeChunk + cfg.resumeAheadChunks),
        'posMs=' + s.positionMs, again ? 'reanchored=true' : 'size=' + s.fileSize);
    }
    return s.resumeChunk;
  }

  // ---------------------------------------------------------------- tokens and candidates

  function sanitizeToken(t) {
    const s = String(t == null ? '' : t).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    return s || ('t' + sha256Hex(Buffer.from(String(t == null ? '' : t))).slice(0, 16));
  }

  // A candidate is either an engine seat (hash + file id, turned into a stream URL by the caller's
  // own dialect helper, because a hardcoded path spelling against a current engine reads exactly
  // like a dead copy) or a plain http seat with its own headers.
  function normalizeCandidate(raw, rank) {
    if (!raw) return null;
    const c = {
      key: '', url: null, headers: {}, hash: null, fileId: null,
      label: 'copy#' + rank, rank,
      demotedUntil: 0, cooledUntil: 0, refused: false, noRange: false,
      won: 0, inflight: 0, fails: 0,
      recentBytes: 0, belowSince: 0,
    };
    if (raw.hash != null && raw.fileId != null && Number.isFinite(Number(raw.fileId))) {
      c.hash = String(raw.hash).toLowerCase();
      c.fileId = Number(raw.fileId);
      c.key = 'h:' + c.hash + ':' + c.fileId;
      if (!engineUrlOf) return null;
    } else if (typeof raw.url === 'string' && /^https?:\/\//i.test(raw.url)) {
      c.url = raw.url;
      c.key = 'u:' + raw.url;
      if (raw.headers && typeof raw.headers === 'object') c.headers = Object.assign({}, raw.headers);
    } else {
      return null;
    }
    if (typeof raw.label === 'string' && raw.label) c.label = raw.label.slice(0, 120);
    return c;
  }

  function candidateUrl(c) {
    if (c.hash != null && c.fileId != null) {
      try { return engineUrlOf ? engineUrlOf({ hash: c.hash, fileId: c.fileId }) : null; } catch (e) { return null; }
    }
    return c.url;
  }

  function countsByLabel(s) {
    const out = {};
    for (const c of s.candidates) if (s.stats.chunksWon[c.key]) out[c.label] = s.stats.chunksWon[c.key];
    return out;
  }

  // ---------------------------------------------------------------- sessions

  function open(spec) {
    const token = sanitizeToken(spec.token);
    if (!token) throw new Error('segcache: session token required');
    const existing = sessions.get(token);
    if (existing) { existing.lastUsed = Date.now(); return existing; }
    const primary = normalizeCandidate(spec.primary, 0);
    if (!primary) throw new Error('segcache: session ' + token + ' has no usable primary copy');
    const candidates = [primary];
    for (const raw of Array.isArray(spec.alts) ? spec.alts : []) {
      if (candidates.length > cfg.maxAlts + 1) break;
      const c = normalizeCandidate(raw, candidates.length);
      if (c && !candidates.some((x) => x.key === c.key)) candidates.push(c);
    }
    if (retired.has(token)) retired.delete(token); // reopened: the live session owns its directory again
    const s = {
      token,
      dir: path.join(cfg.dir, token),
      candidates,
      needMbps: Number(spec.needMbps) > 0 ? Number(spec.needMbps) : null,
      fileSize: Number.isFinite(Number(spec.fileSize)) && Number(spec.fileSize) > 0 ? Number(spec.fileSize) : null,
      contentType: null,
      chunks: new Map(),
      mem: new Map(),
      cursor: null,
      ended: false,
      endOffset: null,
      inflight: 0,
      fetches: new Set(),
      readers: new Set(),
      waiters: new Set(),
      arrivedBytes: 0,
      anyFlowAt: 0,
      anyChunk: false,
      lastCompletionAt: 0,
      estMbps: Number(spec.needMbps) > 0 ? Number(spec.needMbps) : 8,
      // The press's promise, frozen. No switch, no refill and no timeout ever rewrites it.
      promise: Object.freeze({
        quality: Object.freeze(Object.assign({}, spec.quality && typeof spec.quality === 'object' ? spec.quality : {})),
        annotation: Object.freeze({
          degraded: !!(spec.annotation && spec.annotation.degraded),
          measuredKbps: Number.isFinite(Number(spec.annotation && spec.annotation.measuredKbps))
            ? Math.round(Number(spec.annotation.measuredKbps)) : null,
        }),
      }),
      warmGraceMs: num(spec.warmGraceMs, cfg.warmGraceMs),
      bodyWaitMs: num(spec.bodyWaitMs, cfg.bodyWaitMs),
      stallWindowMs: num(spec.stallWindowMs, cfg.stallWindowMs),
      demoteMs: num(spec.demoteMs, cfg.demoteMs),
      racing: spec.racing !== false,
      // Where this press sits in the film. A resume arrives mid-story; the scheduler needs to know
      // that before it decides which chunk matters first. Both stay null for a from-zero press.
      positionMs: Number.isFinite(Number(spec.positionMs)) && Number(spec.positionMs) > 0 ? Number(spec.positionMs) : null,
      durationMs: Number.isFinite(Number(spec.durationMs)) && Number(spec.durationMs) > 0 ? Number(spec.durationMs) : null,
      resumeChunk: undefined, // memoised by resumeTargetChunk once every input is known
      holed: new Set(),       // chunks already reported unreadable-but-recorded (log once each)
      diskTracked: 0,
      stats: {
        openedAt: Date.now(), servedBytes: 0, chunksWon: {}, recalledChunks: 0,
        switches: 0, stalls: 0, warmErrors: 0, loserDiscards: 0,
        waitCount: 0, waitMs: 0, maxWaitMs: 0,
        lastSwitchAt: null, doneLogged: false,
      },
      lastUsed: Date.now(),
      createdAt: Date.now(),
      protectedUntil: Date.now() + cfg.evictGuardMs,
      manifestDirty: false,
      lastManifestAt: 0,
    };
    sessions.set(token, s);
    hydrate(s);
    if (cfg.recall && store) {
      s.contentKey = contentKeyOf(s);
      seedFromStore(s);
    }
    if (onWatched && primary.hash) {
      try { onWatched(primary.hash, primary.fileId); } catch (e) { /* watching is best-effort */ }
    }
    log('SESS OPEN', token.slice(0, 8), 'copies=' + candidates.length, 'primary=' + primary.label,
      s.needMbps ? 'need=' + s.needMbps + 'Mbps' : 'need=?',
      s.fileSize ? 'size=' + (s.fileSize / MB).toFixed(1) + 'MB' : 'size=?',
      s.promise.annotation.degraded ? 'degraded=true kbps=' + s.promise.annotation.measuredKbps : '');
    pump(s);
    return s;
  }

  function get(token) {
    return sessions.get(sanitizeToken(token)) || null;
  }

  // ---------------------------------------------------------------- manifest and chunk files

  function manifestPath(s) { return path.join(s.dir, 'manifest.json'); }
  function chunkPath(s, n, ext) { return path.join(s.dir, n + '.' + ext); }

  function readManifest(s) {
    try { return JSON.parse(fs.readFileSync(manifestPath(s), 'utf8')); } catch (e) { return null; }
  }

  function writeManifest(s) {
    try {
      fs.mkdirSync(s.dir, { recursive: true });
      const obj = {
        v: 1,
        token: s.token,
        chunkBytes: cfg.chunkBytes,
        fileSize: s.fileSize,
        createdAt: s.createdAt,
        updatedAt: Date.now(),
        candidates: s.candidates.map((c) => ({ key: c.key, url: c.url, hash: c.hash, fileId: c.fileId, label: c.label, rank: c.rank })),
        annotation: s.promise.annotation,
        chunks: {},
      };
      for (const ent of s.chunks.entries()) {
        const n = ent[0];
        const rec = ent[1];
        if (rec.state === 'ok') obj.chunks[n] = { sha: rec.sha, bytes: rec.bytes, from: rec.from };
      }
      const tmp = manifestPath(s) + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj));
      fs.renameSync(tmp, manifestPath(s));
      s.manifestDirty = false;
      s.lastManifestAt = Date.now();
    } catch (e) {
      log('SEGS MANIFEST FAIL', s.token.slice(0, 8), e.message);
      s.manifestDirty = true;
    }
  }

  // A restart must not lose a finished half: chunks already on disk with a matching manifest entry
  // come back as served-able, and the reader resumes where it left off.
  function hydrate(s) {
    const m = readManifest(s);
    let restored = 0;
    if (m && m.chunkBytes === cfg.chunkBytes) {
      if (s.fileSize == null && Number(m.fileSize) > 0) s.fileSize = Number(m.fileSize);
      for (const k of Object.keys(m.chunks || {})) {
        const n = Number(k);
        const meta = m.chunks[k];
        try {
          const st = fs.statSync(chunkPath(s, n, 'ok'));
          if (st.size === meta.bytes) {
            s.chunks.set(n, { state: 'ok', sha: meta.sha, bytes: meta.bytes, from: meta.from, notBefore: 0, attempts: [] });
            diskBytes += st.size;
            s.diskTracked += st.size;
            s.anyChunk = true;
            restored++;
          }
        } catch (e) { /* missing or short: refetch */ }
      }
    }
    if (s.fileSize != null) {
      const total = Math.ceil(s.fileSize / cfg.chunkBytes);
      let allOk = total > 0;
      for (let n = 0; n < total; n++) {
        const rec = s.chunks.get(n);
        if (!rec || rec.state !== 'ok') { allOk = false; break; }
      }
      if (allOk) { s.ended = true; s.endOffset = s.fileSize; }
    }
    if (restored) log('SEGS RESUME', s.token.slice(0, 8), 'restored=' + restored + ' chunks from disk');
  }

  function completeChunk(s, n, buf, fromKey) {
    const rec = s.chunks.get(n);
    if (rec && rec.state === 'ok') return false; // someone already won this chunk
    const sha = sha256Hex(buf);
    const part = chunkPath(s, n, 'part');
    const ok = chunkPath(s, n, 'ok');
    try {
      fs.mkdirSync(s.dir, { recursive: true });
      fs.writeFileSync(part, buf);
      fs.renameSync(part, ok);
    } catch (e) {
      log('SEGS WRITE FAIL', s.token.slice(0, 8), 'n=' + n, e.message);
      const cur = s.chunks.get(n) || { notBefore: 0, attempts: [] };
      cur.state = 'queued';
      cur.notBefore = Date.now() + 1000;
      s.chunks.set(n, cur);
      return false;
    }
    s.chunks.set(n, { state: 'ok', sha, bytes: buf.length, from: fromKey, notBefore: 0, attempts: [] });
    diskBytes += buf.length;
    s.diskTracked += buf.length;
    s.anyChunk = true;
    s.stats.chunksWon[fromKey] = (s.stats.chunksWon[fromKey] || 0) + 1;
    const cand = s.candidates.find((c) => c.key === fromKey);
    if (cand) cand.won += buf.length;
    // Mirror into the recall pool: this box now owns these bytes for the NEXT press too. Best-effort -
    // the session already holds its own copy, so a failed mirror costs recall, never playback.
    if (cfg.recall && store && s.contentKey) {
      try { store.putChunk(s.contentKey, n, buf, { fileSize: s.fileSize, chunkBytes: cfg.chunkBytes }); }
      catch (e) { /* the pool forgives; the session does not need it */ }
    }
    refineEstimate(s, buf.length);
    s.manifestDirty = true;
    wake(s);
    return true;
  }

  // The prefetch horizon follows the measured reality, not the opening guess: an exponential
  // average of completed-chunk rates, clamped so neither a burst nor a drought steers the disk.
  function refineEstimate(s, bytes) {
    const now = Date.now();
    if (s.lastCompletionAt > 0 && now > s.lastCompletionAt) {
      const dt = (now - s.lastCompletionAt) / 1000;
      const inst = (bytes * 8) / 1e6 / dt;
      if (inst > 0.05 && inst < 200) {
        s.estMbps = s.estMbps ? Math.max(0.25, Math.min(100, 0.6 * s.estMbps + 0.4 * inst)) : inst;
      }
    }
    s.lastCompletionAt = now;
  }

  function wake(s) {
    for (const w of Array.from(s.waiters)) {
      try { w.test(); } catch (e) { /* a waiter that woke badly is polled by the tick anyway */ }
    }
  }

  function waitFor(s, pred, ms) {
    return new Promise((resolve) => {
      if (pred()) { resolve(true); return; }
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        s.waiters.delete(w);
        resolve(v);
      };
      const w = { test: () => { if (pred()) done(true); } };
      const timer = setTimeout(() => done(false), ms);
      if (timer.unref) timer.unref();
      s.waiters.add(w);
    });
  }

  function stashPartial(a, buf) {
    const pk = a.c.key + '#' + a.n;
    if (partials.has(pk)) return;
    while (partials.size >= MAX_PARTIALS) partials.delete(partials.keys().next().value);
    partials.set(pk, buf);
  }

  function sealEnd(s) {
    const endOff = s.fileSize != null ? s.fileSize : (s.endOffset || 0);
    if (endOff <= 0) return;
    if (s.fileSize == null) s.endOffset = endOff;
    const lastIdx = Math.floor((endOff - 1) / cfg.chunkBytes);
    for (let n = lastIdx + 1; n <= lastIdx + 64; n++) {
      const rec = s.chunks.get(n);
      if (!rec || rec.state !== 'ok') s.chunks.set(n, { state: 'eof', notBefore: 0, attempts: [] });
    }
    wake(s);
  }

  function eligible(c, n, now) {
    if (c.refused) return false;
    if (n !== 0 && c.noRange) return false;
    if ((c.cooledUntil || 0) > now) return false;
    if ((c.demotedUntil || 0) > now) return false;
    if (c.inflight >= PER_CAND_INFLIGHT) return false;
    return true;
  }

  // ---------------------------------------------------------------- fetching

  function startFetch(s, n, c, rec) {
    const url = candidateUrl(c);
    if (!url) { c.refused = true; log('SEGS NO URL', s.token.slice(0, 8), c.label); return; }
    const start = n * cfg.chunkBytes;
    let endExcl = null;
    if (s.fileSize != null) endExcl = Math.min(start + cfg.chunkBytes, s.fileSize);
    if (endExcl != null && start >= endExcl) {
      s.chunks.set(n, { state: 'eof', notBefore: 0, attempts: [] });
      wake(s);
      return;
    }
    // Opportunistic resume: a partial this same copy already streamed for this chunk is prepended
    // instead of thrown away, so a stall costs the bytes it already earned, not all of them.
    const pk = c.key + '#' + n;
    const partial = partials.get(pk);
    const from = start + (partial ? partial.length : 0);
    if (endExcl != null && from >= endExcl) {
      partials.delete(pk);
      s.chunks.set(n, { state: 'eof', notBefore: 0, attempts: [] });
      wake(s);
      return;
    }
    // build 96: a copy that answers every mid-file range with the whole file from zero (the common case
    // for swarm-backed streams) must not be re-asked for byte 900 MB forever and thrown away each time.
    // Ask it for ZERO once, remember how much head to cut off when the body lands, and the chunk fills.
    const wireFrom = c.noRange ? 0 : from;
    const skip = from - wireFrom;
    const headers = Object.assign({}, c.headers, {
      Range: 'bytes=' + wireFrom + '-' + (endExcl != null ? endExcl - 1 : ''),
      'User-Agent': cfg.userAgent,
      Accept: '*/*',
    });
    if (!rec) {
      rec = { state: 'queued', notBefore: 0, attempts: [] };
      s.chunks.set(n, rec);
    }
    rec.attempts = Array.isArray(rec.attempts) ? rec.attempts : [];
    rec.attempts.push(c.key);
    c.inflight++;
    s.inflight++;
    const attempt = {
      s, n, c, url, from, endExcl, wireFrom, skip,
      buf: [], startedAt: Date.now(), lastByteAt: Date.now(),
      settled: false, hops: 0, res: null, req: null, headersTimer: null, idleTimer: null,
    };
    s.fetches.add(attempt);
    launch(attempt, headers, 0);
  }

  function launch(a, headers, hop) {
    const mod = /^https:/i.test(a.url) ? https : http;
    let parsed;
    try { parsed = new URL(a.url); } catch (e) { return settle(a, 'bad-url'); }
    const req = mod.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      headers,
    }, (res) => {
      if (a.settled) { res.destroy(); return; }
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location && hop < 4) {
        res.resume();
        let next = res.headers.location;
        try { next = new URL(next, a.url).toString(); } catch (e) { /* keep as-is */ }
        a.url = next;
        return launch(a, headers, hop + 1);
      }
      if (code === 200 && a.wireFrom > 0) {
        // This copy answered a mid-file range with the whole file from byte zero: it does not do
        // ranges. Mark the copy so the NEXT attempt asks from zero and cuts the head off itself;
        // this attempt pays for the lesson and the chunk stays owed.
        res.resume();
        a.c.noRange = true;
        return settle(a, 'no-range');
      }
      if (code !== 206 && code !== 200) {
        res.resume();
        if (code === 404 || code === 410) {
          a.c.refused = true;
          log('SEGS REFUSED', a.s.token.slice(0, 8), a.c.label, 'HTTP ' + code);
          return settle(a, 'refused');
        }
        a.c.cooledUntil = Date.now() + (code === 403 || code === 429 ? 15000 : 10000);
        return settle(a, 'http-' + code);
      }
      a.res = res;
      if (!a.s.contentType && res.headers['content-type']) a.s.contentType = String(res.headers['content-type']);
      if (a.s.fileSize == null) {
        const m = res.headers['content-range'] && /^bytes \d+-\d+\/(\d+)$/i.exec(String(res.headers['content-range']));
        // build 96 loop: a content-range proves byte identity and is always trusted. A bare content-length
        // on a plain 200 is only believed when the body claims to be picture — an addon answering an
        // open-ended read with its own HTML page used to donate its page size as the film's fileSize,
        // after which every chunk past "one megabyte" read as beyond-the-end and the session died young.
        const acceptType = String(res.headers['content-type'] || '');
        if (m) { a.s.fileSize = Number(m[1]); a.s.manifestDirty = true; }
        else if (code === 200 && res.headers['content-length']
            && (acceptType === '' || /^video\//i.test(acceptType))) {
          a.s.fileSize = Number(res.headers['content-length']); a.s.manifestDirty = true;
        }
      }
      armIdle(a);
      res.on('data', (d) => {
        if (a.settled) return;
        a.buf.push(d);
        a.lastByteAt = Date.now();
        a.c.recentBytes += d.length;
        a.s.arrivedBytes += d.length;
        a.s.anyFlowAt = Date.now();
        armIdle(a);
        // A server that ignores the range and starts at zero can overshoot one chunk; cut it loose
        // and bank what we have - the head of the file is exactly what chunk zero needs. With a
        // skipped head (no-range copies) the overshoot budget grows by the skip, never below it.
        if (a.wireFrom === 0 && bufLen(a) > (a.skip || 0) + cfg.chunkBytes) {
          try { a.req.destroy(); } catch (e) { /* already gone */ }
          settle(a, 'end');
        }
      });
      res.on('end', () => settle(a, 'end'));
      res.on('aborted', () => settle(a, 'aborted'));
      res.on('error', (e) => settle(a, 'res-error:' + e.message));
    });
    a.req = req;
    a.headersTimer = setTimeout(() => { if (!a.settled && !a.res) settle(a, 'no-headers'); }, cfg.ttfbMs);
    if (a.headersTimer.unref) a.headersTimer.unref();
    req.on('error', (e) => settle(a, 'req-error:' + e.message));
    req.end();
  }

  function armIdle(a) {
    clearTimeout(a.idleTimer);
    a.idleTimer = setTimeout(() => { if (!a.settled) settle(a, 'idle'); }, cfg.fetchIdleMs);
    if (a.idleTimer.unref) a.idleTimer.unref();
  }

  function settle(a, cause) {
    if (a.settled) return;
    a.settled = true;
    clearTimeout(a.headersTimer);
    clearTimeout(a.idleTimer);
    try { if (a.res) a.res.destroy(); } catch (e) { /* already gone */ }
    try { if (a.req) a.req.destroy(); } catch (e) { /* already gone */ }
    const s = a.s, c = a.c, n = a.n;
    c.inflight--;
    s.inflight--;
    if (s.fetches) s.fetches.delete(a);
    const rec = s.chunks.get(n) || { state: 'queued', notBefore: 0, attempts: [] };
    rec.attempts = Array.isArray(rec.attempts) ? rec.attempts.filter((k) => k !== c.key) : [];
    s.chunks.set(n, rec);

    const raw = Buffer.concat(a.buf, bufLen(a));
    // Cut the discarded head off before any completion bookkeeping: everything downstream (want,
    // partials, races) reasons about logical bytes starting at `from`, never about wire offsets.
    const buf = a.skip ? raw.subarray(Math.min(a.skip, raw.length)) : raw;
    const want = a.endExcl != null ? a.endExcl - a.from : cfg.chunkBytes - (a.from - n * cfg.chunkBytes);

    // build 96 loop: what a host actually delivers is household knowledge, not session trivia. One settled
    // read from one origin feeds the reputation ledger so tomorrow's press starts with tonight's proof
    // instead of rediscovering a crawling file host from scratch. Only http copies have an origin to judge.
    if (c.url) {
      let origin = '';
      try { origin = new URL(c.url).origin; } catch (e) { origin = ''; }
      if (origin) {
        hostrep.record(origin, {
          ok: cause === 'end' && buf.length >= 4096,
          bytes: buf.length,
          ms: Date.now() - a.startedAt,
        });
      }
    }

    if (cause === 'end' && buf.length > 0 && (a.endExcl == null || buf.length >= want)) {
      if (rec.state === 'ok') {
        // Lost the race: keep the partial for a later opportunistic resume, count it, move on.
        if (buf.length > 0) stashPartial(a, buf);
        s.stats.loserDiscards++;
        wake(s);
        return;
      }
      const outBuf = buf.length > want ? buf.subarray(0, want) : buf;
      const won = completeChunk(s, n, outBuf, c.key);
      if (!won) stashPartial(a, buf);
      else partials.delete(c.key + '#' + n);
      if (a.endExcl == null && outBuf.length < want) {
        // build 96 loop: a short clean close used to mean "the film ended here" for the WHOLE session —
        // so one bad candidate (an addon answering an open-ended read with its own configure page in
        // text/html) sealed every later reader at the first megabyte and the television hung on a
        // playlist that never grew. Seal only when the body at least claims to be picture.
        const ctype = String((a.res && a.res.headers && a.res.headers['content-type']) || '');
        const mediaLike = ctype === '' || /^video\//i.test(ctype);
        if (mediaLike) {
          s.ended = true;
          s.endOffset = Math.max(s.endOffset || 0, n * cfg.chunkBytes + outBuf.length);
          sealEnd(s);
        } else {
          log('SEGS NOT FILM', s.token.slice(0, 8), c.label, 'answered an open-ended read with '
            + (ctype.split(';')[0] || 'unknown') + ' — keeping the session alive');
        }
      }
      wake(s);
      pump(s);
      return;
    }

    // Everything below is a failure of this attempt: the chunk stays owed, the copy pays for it.
    if (buf.length > 0) stashPartial(a, buf);
    c.fails++;
    if (cause === 'no-range') log('SEGS NO RANGE', s.token.slice(0, 8), c.label, 'answers a mid-file range with the whole file');
    else if (cause === 'refused') { /* logged at refusal */ }
    else if (cause === 'no-headers') log('SEGS TIMEOUT', s.token.slice(0, 8), c.label, 'n=' + n, 'no headers within ' + cfg.ttfbMs + 'ms');
    else if (cause === 'idle') log('SEGS IDLE', s.token.slice(0, 8), c.label, 'n=' + n, 'silent for ' + cfg.fetchIdleMs + 'ms');
    if (cause !== 'refused' && cause !== 'no-range' && cause !== 'stalled'
      && c.fails >= 3 && (c.demotedUntil || 0) <= Date.now()) {
      c.demotedUntil = Date.now() + s.demoteMs;
      log('SEGS SICK', s.token.slice(0, 8), c.label, 'fails=' + c.fails, 'demoted ' + s.demoteMs + 'ms');
    }
    const backoff = Date.now() + (c.fails >= 2 ? 2000 : 500);
    if (!rec.notBefore || rec.notBefore < backoff) rec.notBefore = backoff;
    wake(s);
    pump(s);
  }

  // ---------------------------------------------------------------- scheduling

  function pump(s) {
    if (stopped) return;
    const now = Date.now();
    // Prefetch horizon: estimated bitrate x prefetch seconds, clamped so neither a runaway
    // estimate nor a stubborn floor can fill the disk overnight.
    const horizonBytes = Math.max(16 * MB, Math.min(384 * MB, Math.round(s.estMbps * 125000 * cfg.prefetchSec)));
    let horizonChunk = Math.ceil(horizonBytes / cfg.chunkBytes);
    // Never let the horizon fall behind what a reader is standing on.
    const readerChunks = [];
    let readerChunk = null;
    for (const r of s.readers) {
      const rc = Math.floor(r.off / cfg.chunkBytes);
      if (readerChunk == null || rc < readerChunk) readerChunk = rc;
      if (readerChunks.indexOf(rc) === -1) readerChunks.push(rc);
    }
    if (readerChunk != null) horizonChunk = Math.max(horizonChunk, readerChunk + URGENT_AHEAD + 1);
    // A resumed press owes the viewer the window under their playhead first. Raise the horizon so a
    // prefetch budget sized for byte zero can never clip that window, then clamp to the file below.
    const resumeChunk = resumeTargetChunk(s);
    if (resumeChunk != null) horizonChunk = Math.max(horizonChunk, resumeChunk + cfg.resumeAheadChunks);
    if (s.fileSize != null) horizonChunk = Math.min(horizonChunk, Math.max(0, Math.ceil(s.fileSize / cfg.chunkBytes) - 1));
    if (s.ended && s.fileSize == null && s.endOffset > 0) {
      horizonChunk = Math.max(horizonChunk, Math.floor((s.endOffset - 1) / cfg.chunkBytes));
      sealEnd(s);
    }
    // Write cursor: the lowest chunk the cache still owes the stream.
    let cursor = null;
    for (let n = 0; n <= horizonChunk; n++) {
      const rec = s.chunks.get(n);
      if (rec && (rec.state === 'ok' || rec.state === 'eof')) continue;
      cursor = n;
      break;
    }
    s.cursor = cursor;
    if (cursor == null) return;
    if (s.inflight >= GLOBAL_INFLIGHT) return;
    // Order of attack, build 97: the resume window first (the chunks the screen will sit on within
    // seconds of pressing play), then live readers' urgent neighbourhood (a mid-film seek lands here
    // even without a resume hint), then the historic bottom-up fill. planFetchOrder dedupes and drops
    // what is already cached, so no chunk is ever requested twice in one pass.
    const lastChunk = s.fileSize != null ? Math.max(0, Math.ceil(s.fileSize / cfg.chunkBytes) - 1) : horizonChunk;
    const order = planFetchOrder({
      resumeChunk, readerChunks, cursor, horizonChunk, lastChunk,
      behindChunks: cfg.resumeBehindChunks, aheadChunks: cfg.resumeAheadChunks, urgentAhead: URGENT_AHEAD,
      isDone: (n) => {
        const rec = s.chunks.get(n);
        return !!(rec && (rec.state === 'ok' || rec.state === 'eof'));
      },
    });
    for (const n of order) {
      if (s.inflight >= GLOBAL_INFLIGHT) break;
      const rec = s.chunks.get(n);
      if (rec && (rec.state === 'ok' || rec.state === 'eof')) continue;
      if (rec && rec.notBefore > now) continue;
      const live = rec && Array.isArray(rec.attempts) ? rec.attempts.length : 0;
      let pool = s.candidates.filter((c) => eligible(c, n, now));
      // A stall cascade bans one copy at a time, and with only a handful of copies they can all sit
      // banned at once: eligible() then leaves an empty pool while the pipeline still has headroom,
      // and pump starts nothing anywhere even though readers keep eating cached chunks. That dark
      // window is the shape viewers feel as "it downloaded a little, then stopped again". Ride the
      // copy whose ban lifts soonest instead - but only while global headroom exists: an empty pool
      // caused purely by per-copy caps means six fetches are already flowing and pausing is correct.
      if (!pool.length && s.inflight < GLOBAL_INFLIGHT) {
        // Ride whichever copy becomes eligible again soonest: a copy carries two clocks against it
        // (stall ban and http cool-off) and the right passenger is the one whose last clock runs out
        // first, never one merely past its inflight cap - those are already flowing and pausing is due.
        const liftAt = (c) => Math.max(c.demotedUntil || 0, c.cooledUntil || 0);
        pool = s.candidates
          .filter((c) => !c.refused && c.inflight < PER_CAND_INFLIGHT)
          .sort((x, y) => liftAt(x) - liftAt(y));
        if (pool.length && now - (s.lastBlackoutAt || 0) > 5000) {
          s.lastBlackoutAt = now;
          let banned = 0, cooled = 0, capped = 0, ranged = 0;
          for (const c of s.candidates) {
            if (c.refused) continue;
            if ((c.demotedUntil || 0) > now) banned++;
            else if ((c.cooledUntil || 0) > now) cooled++;
            else if (c.inflight >= PER_CAND_INFLIGHT) capped++;
            else if (n !== 0 && c.noRange) ranged++;
          }
          log('SEGS BLACKOUT FALLBACK', s.token.slice(0, 8),
            'eligible pool empty (total=' + s.candidates.length + ' banned=' + banned
            + ' cooled=' + cooled + ' capped=' + capped + ' noRange=' + ranged + ')',
            'riding', pool[0].label, 'liftInMs=' + Math.max(0, liftAt(pool[0]) - now));
        }
      }
      if (!pool.length) continue;
      // Round robin by deficit: the copy that has carried the least lately goes first, with the
      // ranked-best seat given a head start so the opening chunks ride the best copy until it has
      // carried enough more than its rivals - or falters.
      const scored = pool
        .map((c) => ({ c, score: c.won - (c.rank === 0 ? HEAD_START_CHUNKS * cfg.chunkBytes : 0) + c.inflight * 65536 }))
        .sort((x, y) => x.score - y.score);
      const wantRace = s.racing && readerChunk != null
        && n >= readerChunk && n <= readerChunk + URGENT_AHEAD && scored.length >= 2;
      const maxLive = wantRace ? 2 : 1;
      if (live >= maxLive) continue;
      startFetch(s, n, scored[0].c, rec);
      if (wantRace && live < 2) startFetch(s, n, scored[1].c, rec);
    }
  }

  function monitorStalls(s, now) {
    if (!s.readers.size || s.ended || s.cursor == null) return;
    if (now - s.stats.openedAt < 2000) return; // a cold start is not a stall
    // The preferred source is the best-ranked copy still inside its promise: the one the stream is
    // supposed to be riding. Its yield under the floor for the whole window is a stall, whoever
    // else is flowing - the reader keeps eating cached chunks while its chunks move house.
    let preferred = null;
    for (const c of s.candidates) {
      if ((c.demotedUntil || 0) <= now && !c.refused) { preferred = c; break; }
    }
    if (!preferred) return;
    const rateKibPs = (preferred.recentBytes / 1024) / (TICK_MS / 1000);
    preferred.recentBytes = 0;
    if (rateKibPs < cfg.stallKibPs) {
      if (!preferred.belowSince) preferred.belowSince = now;
      if (now - preferred.belowSince >= s.stallWindowMs) stallEvent(s, preferred, rateKibPs, now);
    } else {
      preferred.belowSince = 0;
    }
  }

  function stallEvent(s, c, rateKibPs, now) {
    s.stats.stalls++;
    s.stats.switches++;
    s.stats.lastSwitchAt = now;
    c.demotedUntil = now + s.demoteMs;
    c.belowSince = 0;
    c.recentBytes = 0;
    let moved = 0;
    if (s.fetches) {
      for (const a of Array.from(s.fetches)) {
        if (a.c === c && !a.settled) { settle(a, 'stalled'); moved++; }
      }
    }
    log('SEGS STALL', s.token.slice(0, 8), 'copy=' + c.label,
      'rate=' + rateKibPs.toFixed(0) + 'KiB/s', 'under-floor-for=' + s.stallWindowMs + 'ms',
      'moved ' + moved + ' chunks on', 'demote=' + s.demoteMs + 'ms', 'switches=' + s.stats.switches);
    pump(s);
  }

  // ---------------------------------------------------------------- reader plumbing

  function readChunkBuf(s, n) {
    if (s.mem.has(n)) {
      const b = s.mem.get(n);
      s.mem.delete(n);
      s.mem.set(n, b); // refresh the little LRU
      return b;
    }
    let b = null;
    if (s.storeKey) {
      try { b = store.readChunk(s.storeKey, n); } catch (e) { b = null; }
    }
    if (!b) {
      try { b = fs.readFileSync(chunkPath(s, n, 'ok')); } catch (e) { return null; }
    }
    s.mem.set(n, b);
    while (s.mem.size > cfg.memChunks) s.mem.delete(s.mem.keys().next().value);
    return b;
  }

  function chunkSlice(s, cursor) {
    const n = Math.floor(cursor / cfg.chunkBytes);
    const rec = s.chunks.get(n);
    if (!rec || rec.state !== 'ok') return null;
    const local = cursor - n * cfg.chunkBytes;
    if (local >= rec.bytes) return null;
    const b = readChunkBuf(s, n);
    if (!b) {
      // Recorded as whole but unreadable: the pool entry lost files, a write failed silently, or a
      // cleaner passed through. Left alone this chunk answers null forever - the serve loop spins on
      // metadata that says "ready" while the disk says nothing, and the viewer's connection starves
      // at exactly this chunk. Requeue it like any owed chunk, say so once per chunk, and let pump
      // refetch from whatever copy is still honest.
      if (!s.holed.has(n)) {
        s.holed.add(n);
        rec.state = 'queued';
        rec.notBefore = 0;
        rec.attempts = [];
        log('SEGS HOLE', s.token.slice(0, 8), 'chunk=' + n, 'recorded ok but unreadable - refetching');
        wake(s);
        pump(s);
      }
      return null;
    }
    return b.subarray(local);
  }

  function pastEnd(s, off) {
    if (s.fileSize != null) return off >= s.fileSize;
    return s.endOffset != null && off >= s.endOffset;
  }

  // Waits for the byte the reader stands on. The bargain mirrors the cushion's: while anything is
  // still flowing (or the session has never been fed), patience is measured against the warm grace
  // or the body budget; when every copy has gone quiet above the floor, the answer is `warming`,
  // never a torn chunk and never an endless hang.
  async function awaitProgress(s, reader, closed) {
    const t0 = Date.now();
    for (;;) {
      if (closed()) return 'closed';
      const n = Math.floor(reader.off / cfg.chunkBytes);
      const rec = s.chunks.get(n);
      // Ready means the bytes are actually retrievable, not merely recorded: a chunk whose data went
      // missing would otherwise answer "ready" here and spin the serve loop against empty metadata.
      // chunkSlice doubles as the reachability probe - it heals such a chunk on first contact.
      if (rec && rec.state === 'ok' && reader.off - n * cfg.chunkBytes < rec.bytes
          && chunkSlice(s, reader.off) !== null) {
        // A wait this long IS buffering time the viewer felt, even when the bytes eventually landed:
        // bank it so session summaries can be compared across prefetch settings instead of guessed
        // from stall counts alone. Sub-250ms gaps are normal chunk-boundary jitter, not pain.
        const waitedMs = Date.now() - t0;
        if (waitedMs >= 250) {
          s.stats.waitCount++;
          s.stats.waitMs += waitedMs;
          if (waitedMs > s.stats.maxWaitMs) s.stats.maxWaitMs = waitedMs;
        }
        return 'ready';
      }
      if (rec && rec.state === 'eof') return 'eof';
      if (s.ended && pastEnd(s, reader.off)) return 'eof';
      pump(s);
      const waited = Date.now() - t0;
      const flowAge = Date.now() - Math.max(s.anyFlowAt || 0, s.stats.openedAt);
      const neverFed = s.arrivedBytes === 0 && !s.anyChunk;
      const budget = (neverFed || flowAge >= s.warmGraceMs) ? s.warmGraceMs : s.bodyWaitMs;
      if (waited >= budget) {
        if (neverFed || flowAge >= s.warmGraceMs) {
          // Counted where the verdict is born, so every surface - HTTP or raw reader - records it.
          s.stats.warmErrors++;
          return 'warming';
        }
        return 'timeout';
      }
      await waitFor(s, () => {
        if (closed()) return true;
        const rr = s.chunks.get(Math.floor(reader.off / cfg.chunkBytes));
        if (rr && (rr.state === 'ok' || rr.state === 'eof')) return true;
        if (s.ended && pastEnd(s, reader.off)) return true;
        return chunkSlice(s, reader.off) !== null;
      }, Math.min(1000, budget - waited));
    }
  }

  // ---------------------------------------------------------------- HTTP surface

  async function serveHttp(req, res, token, info) {
    try {
      return await serveHttpInner(req, res, token, info || {});
    } catch (e) {
      log('SEGS SERVE ERROR', sanitizeToken(token).slice(0, 8), e && e.message ? e.message : String(e));
      if (!res.headersSent) throw e; // let the cushion answer instead
      try { res.end(); } catch (e2) { /* client gone */ }
      return { handled: true };
    }
  }

  async function serveHttpInner(req, res, token, info) {
    let s = sessions.get(sanitizeToken(token));
    if (!s) {
      try {
        s = open({
          token,
          primary: info.primary || {
            url: info.url, headers: info.headers, hash: info.hash, fileId: info.fileId, label: info.label,
          },
          alts: info.alts,
          needMbps: info.needMbps,
          fileSize: info.fileSize,
          quality: info.quality,
          annotation: info.annotation,
          warmGraceMs: info.warmGraceMs,
          bodyWaitMs: info.bodyWaitMs,
          positionMs: info.positionMs,
          durationMs: info.durationMs,
        });
      } catch (e) {
        return { handled: false, reason: 'open-failed: ' + (e && e.message ? e.message : String(e)) };
      }
    }
    s.lastUsed = Date.now();
    if (onWatched && s.candidates[0].hash) {
      try { onWatched(s.candidates[0].hash, s.candidates[0].fileId); } catch (e) { /* best-effort */ }
    }

    const range = parseRangeHeader(req.headers.range);
    if (range && range.multiple) return { handled: false, reason: 'multi-range' };
    let begin = 0;
    let end = null;
    let ranged = false;
    if (range) {
      ranged = true;
      if (range.suffix != null) {
        if (s.fileSize == null) return { handled: false, reason: 'suffix-range-unknown-size' };
        begin = Math.max(0, s.fileSize - range.suffix);
        end = s.fileSize - 1;
      } else {
        begin = range.begin;
        end = range.end;
      }
      if (s.fileSize != null && begin >= s.fileSize) {
        res.writeHead(416, { 'content-range': 'bytes */' + s.fileSize });
        res.end();
        return { handled: true };
      }
    }
    if (end == null) end = s.fileSize != null ? s.fileSize - 1 : null;
    if (end != null && s.fileSize != null && end > s.fileSize - 1) end = s.fileSize - 1;

    const reader = { off: begin };
    s.readers.add(reader);
    const ttfbAt = Date.now();
    // Headers wait for the first byte that is actually going out. A warmed answer owes the reader a
    // clean 503, and Node throws ERR_HTTP_HEADERS_SENT on any writeHead after the first (measured on
    // v26), so emitting 206 up front would both lie about the outcome and kill the 503 path outright.
    let headersOut = false;
    const outHeaders = () => {
      if (headersOut) return;
      headersOut = true;
      const hdrs = { 'accept-ranges': 'bytes' };
      if (ranged) {
        hdrs['content-range'] = 'bytes ' + begin + '-' + (end == null ? '*' : end) + '/' + (s.fileSize != null ? s.fileSize : '*');
        if (end != null) hdrs['content-length'] = String(end - begin + 1);
      } else if (s.fileSize != null) {
        hdrs['content-length'] = String(s.fileSize - begin);
      }
      if (s.contentType) hdrs['content-type'] = s.contentType;
      hdrs['x-hub-segcache'] = '1';
      if (s.promise.annotation.degraded) {
        hdrs['x-hub-degraded'] = '1';
        if (s.promise.annotation.measuredKbps != null) hdrs['x-hub-measured-kbps'] = String(s.promise.annotation.measuredKbps);
      }
      res.writeHead(ranged ? 206 : 200, hdrs);
      if (res.flushHeaders) res.flushHeaders();
      log('SEGS TTFB', s.token.slice(0, 8), 'ms=' + (Date.now() - ttfbAt),
        'status=' + (ranged ? 206 : 200), 'range=' + (req.headers.range || 'none'), 'note=segcache');
    };

    let cursor = begin;
    let delivered = 0;
    let cause = 'eof';
    let closedByClient = false;
    const onClose = () => { closedByClient = true; wake(s); };
    res.on('close', onClose);
    try {
      for (;;) {
        if (closedByClient || res.writableEnded || res.destroyed) { cause = 'client-disconnect'; break; }
        if (end != null && cursor > end) { cause = 'eof'; break; }
        if (s.fileSize == null && s.ended && s.endOffset != null && cursor >= s.endOffset) { cause = 'eof'; break; }
        const got = chunkSlice(s, cursor);
        if (got) {
          outHeaders();
          const take = end != null ? Math.min(got.length, end - cursor + 1) : got.length;
          const slice = take === got.length ? got : got.subarray(0, take);
          reader.off = cursor + slice.length;
          const ok = res.write(slice);
          delivered += slice.length;
          s.stats.servedBytes += slice.length;
          cursor += slice.length;
          pump(s);
          if (!ok) {
            await new Promise((r) => {
              const t = setTimeout(r, 5000);
              if (t.unref) t.unref();
              res.once('drain', () => { clearTimeout(t); r(); });
            });
          }
          continue;
        }
        const verdict = await awaitProgress(s, reader, () => closedByClient || res.writableEnded || res.destroyed);
        if (verdict === 'ready') continue;
        if (verdict === 'warming') { cause = 'warming'; break; }
        if (verdict === 'eof') { cause = 'eof'; break; }
        cause = 'timeout';
        break;
      }
    } finally {
      s.readers.delete(reader);
      res.removeListener('close', onClose);
    }

    const promised = end != null ? end - begin + 1 : (s.fileSize != null ? s.fileSize - begin : null);
    // A clean 503 only while nothing has been committed to the wire. Once bytes have flowed under a
    // 206 the status is spoken already; fall through to the short-body cut and let the reader retry.
    // The same honesty applies when the wait ended in timeout having delivered NOTHING: destroying
    // there reads to the client as a reset (measured: curl saw an empty reply, code 000), while a 503
    // with the copy census tells it exactly what to do next.
    const stalledEmpty = cause === 'timeout' && delivered === 0;
    if ((cause === 'warming' || stalledEmpty) && !headersOut) {
      const body = {
        error: stalledEmpty ? 'stalled-empty' : 'warming',
        warming: true,
        detail: stalledEmpty
          ? 'no byte of this title arrived within ' + s.bodyWaitMs + 'ms while every copy was gated or slow'
          : 'every copy of this title stayed under the floor for ' + s.warmGraceMs + 'ms while the reader waited',
        retryAfterMs: 5000,
        floorMbps: cfg.floorMbps,
        copies: s.candidates.map((c) => ({
          label: c.label, rank: c.rank,
          refused: c.refused, demoted: (c.demotedUntil || 0) > Date.now(),
        })),
      };
      if (s.candidates[0].hash) { body.hash = s.candidates[0].hash; body.fileId = s.candidates[0].fileId; }
      if (s.promise.annotation.degraded) { body.degraded = true; body.measuredKbps = s.promise.annotation.measuredKbps; }
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '5' });
      res.end(JSON.stringify(body));
      log(stalledEmpty ? 'SEGS STALLWAIT' : 'SEGS WARM', s.token.slice(0, 8),
        'ms=' + (Date.now() - ttfbAt),
        'waited=' + (stalledEmpty ? s.bodyWaitMs : s.warmGraceMs) + 'ms',
        'copies=' + s.candidates.length);
      return { handled: true };
    }
    if (cause === 'client-disconnect') {
      log('SEGS END', s.token.slice(0, 8), 'client-left', 'deliveredKB=' + (delivered / 1024).toFixed(0),
        'elapsedMs=' + (Date.now() - ttfbAt));
      return { handled: true };
    }
    const shortBody = promised != null && delivered < promised;
    if (shortBody) {
      // A broken promise is worse than a short one only when the player can tell the difference;
      // destroy and let it retry, exactly as the cushion does.
      log('SEGS CUT', s.token.slice(0, 8), 'cause=' + cause,
        'deliveredKB=' + (delivered / 1024).toFixed(0), 'promisedKB=' + (promised / 1024).toFixed(0),
        'elapsedMs=' + (Date.now() - ttfbAt), 'switches=' + s.stats.switches, 'stalls=' + s.stats.stalls,
        'waits=' + s.stats.waitCount, 'waitMs=' + s.stats.waitMs, 'maxWaitMs=' + s.stats.maxWaitMs);
      try { res.destroy(); } catch (e) { /* already gone */ }
      return { handled: true };
    }
    const elapsedMs = Date.now() - ttfbAt;
    const mbps = elapsedMs > 0 ? (delivered * 8) / 1e6 / (elapsedMs / 1000) : 0;
    log('SEGS END', s.token.slice(0, 8), 'bytes=' + delivered, 'mbps=' + mbps.toFixed(1),
      'elapsedMs=' + elapsedMs, 'chunksWon=' + JSON.stringify(countsByLabel(s)),
      'switches=' + s.stats.switches, 'stalls=' + s.stats.stalls,
      'waits=' + s.stats.waitCount, 'waitMs=' + s.stats.waitMs, 'maxWaitMs=' + s.stats.maxWaitMs);
    try { res.end(); } catch (e) { /* already gone */ }
    return { handled: true };
  }

  // Raw reader used by the gate harness and any caller that wants buffers, not headers. Same
  // bargains as the HTTP surface: continuous offsets, whole chunks or a clean warming answer.
  async function pull(token, offset, maxBytes, opts) {
    opts = opts || {};
    let s = sessions.get(sanitizeToken(token));
    if (!s) {
      if (!opts.spec) throw new Error('segcache pull: no session for ' + token);
      s = open(Object.assign({ token }, opts.spec));
    }
    s.lastUsed = Date.now();
    const reader = { off: offset };
    s.readers.add(reader);
    const want = Math.max(1, Number(maxBytes) > 0 ? Number(maxBytes) : cfg.chunkBytes);
    try {
      for (;;) {
        const got = chunkSlice(s, reader.off);
        if (got) {
          const slice = got.subarray(0, Math.min(got.length, want));
          s.stats.servedBytes += slice.length;
          const from = reader.off;
          reader.off += slice.length;
          return { buf: slice, eof: false, offset: from };
        }
        const rec = s.chunks.get(Math.floor(reader.off / cfg.chunkBytes));
        if (rec && rec.state === 'eof') return { buf: null, eof: true, offset: reader.off };
        if (s.ended && pastEnd(s, reader.off)) return { buf: null, eof: true, offset: reader.off };
        const verdict = await awaitProgress(s, reader, () => false);
        if (verdict === 'warming') return { buf: null, warming: true, waitedMs: Date.now() - s.stats.openedAt, offset: reader.off };
        if (verdict === 'timeout') return { buf: null, stalled: true, offset: reader.off };
        if (verdict === 'eof') return { buf: null, eof: true, offset: reader.off };
        // 'ready' or 'closed': loop and re-check.
      }
    } finally {
      s.readers.delete(reader);
    }
  }

  // ---------------------------------------------------------------- lifecycle

  function release(s, reason) {
    if (s.storePinned && store) {
      try { store.unpin(s.storeKey); } catch (e) { /* unpinning is best-effort */ }
    }
    if (!s.stats.doneLogged) {
      s.stats.doneLogged = true;
      const durationMs = Date.now() - s.stats.openedAt;
      const mbps = durationMs > 0 ? (s.stats.servedBytes * 8) / 1e6 / (durationMs / 1000) : 0;
      log('SEGS DONE', s.token.slice(0, 8), 'reason=' + reason, 'durationMs=' + durationMs,
        'servedMB=' + (s.stats.servedBytes / MB).toFixed(1), 'avgMbps=' + mbps.toFixed(2),
        'chunksWon=' + JSON.stringify(countsByLabel(s)), 'switches=' + s.stats.switches,
        'stalls=' + s.stats.stalls, 'warmErrors=' + s.stats.warmErrors,
        'waits=' + s.stats.waitCount, 'waitMs=' + s.stats.waitMs,
        'ended=' + (s.ended ? 'yes' : 'no'));
      writeManifest(s);
    }
    retired.set(s.token, { dir: s.dir, bytes: s.diskTracked, at: Date.now() });
    sessions.delete(s.token);
  }

  function reapRetired(now) {
    for (const ent of Array.from(retired.entries())) {
      const t = ent[0];
      const r = ent[1];
      if (sessions.has(t)) { retired.delete(t); continue; } // reopened: the live session owns it
      if (now - r.at > cfg.retireMs) {
        try { fs.rmSync(r.dir, { recursive: true, force: true }); } catch (e) { /* next tick */ }
        diskBytes -= r.bytes;
        retired.delete(t);
      }
    }
  }

  function evictIfNeeded() {
    if (diskBytes <= cfg.maxBytes) return;
    const now = Date.now();
    const victims = Array.from(sessions.values())
      .filter((s) => !s.readers.size && now >= s.protectedUntil)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    let i = 0;
    while (diskBytes > cfg.maxBytes * 0.9 && i < victims.length) {
      const v = victims[i++];
      try { fs.rmSync(v.dir, { recursive: true, force: true }); } catch (e) { /* next tick */ }
      diskBytes -= v.diskTracked;
      sessions.delete(v.token);
      log('SEGS EVICT', v.token.slice(0, 8), 'freed ' + (v.diskTracked / MB).toFixed(1) + 'MB',
        'disk=' + (diskBytes / MB).toFixed(0) + 'MB');
    }
  }

  function tickOnce() {
    const now = Date.now();
    for (const s of Array.from(sessions.values())) {
      if (stopped) break;
      pump(s);
      monitorStalls(s, now);
      wake(s); // safety net: a missed notification costs latency, never correctness
      if (s.manifestDirty && now - (s.lastManifestAt || 0) > MANIFEST_FLUSH_MS) writeManifest(s);
      if (!s.readers.size) {
        const quietFor = now - s.lastUsed;
        if (s.ended && quietFor > cfg.releaseGraceMs) release(s, 'finished');
        else if (!s.ended && quietFor > cfg.idleMs) release(s, 'idle');
      }
    }
    reapRetired(now);
    evictIfNeeded();
    if (now - orphanSweepAt > 3600 * 1000) { orphanSweepAt = now; sweepOrphans(); }
  }

  const tickTimer = setInterval(() => {
    try { tickOnce(); } catch (e) { log('SEGS TICK FAIL', e && e.message ? e.message : String(e)); }
  }, TICK_MS);
  if (tickTimer.unref) tickTimer.unref();

  function shutdown() {
    stopped = true;
    clearInterval(tickTimer);
    for (const s of sessions.values()) if (s.manifestDirty) writeManifest(s);
  }

  function stats(token) {
    const list = token != null
      ? [sessions.get(sanitizeToken(token))].filter(Boolean)
      : Array.from(sessions.values());
    return list.map((s) => ({
      token: s.token,
      openedAt: s.stats.openedAt,
      lastedMs: Date.now() - s.stats.openedAt,
      readers: s.readers.size,
      ended: s.ended,
      fileSize: s.fileSize,
      cursor: s.cursor,
      chunksOk: Array.from(s.chunks.values()).filter((r) => r.state === 'ok').length,
      servedBytes: s.stats.servedBytes,
      recalledChunks: s.stats.recalledChunks || 0,
      chunksWon: countsByLabel(s),
      switches: s.stats.switches,
      stalls: s.stats.stalls,
      warmErrors: s.stats.warmErrors,
      loserDiscards: s.stats.loserDiscards,
      quality: s.promise.quality,
      annotation: s.promise.annotation,
      candidates: s.candidates.map((c) => ({
        label: c.label, rank: c.rank, wonKB: Math.round(c.won / 1024),
        demoted: (c.demotedUntil || 0) > Date.now(), refused: c.refused,
      })),
      estMbps: Math.round(s.estMbps * 10) / 10,
    }));
  }

  // The cache sizes an operator reads when the box is slow or the disk is full: what the segment
  // cache holds on disk against its cap, how many sessions and retired dirs it carries, and what the
  // recall pool mirrors. A function, not a snapshot, so the caller reads it live at log time.
  function bounds() {
    let storeBytes = 0;
    let storeEntries = 0;
    if (store) {
      try {
        const st = store.stats();
        storeBytes = st.bytes;
        storeEntries = st.entries.length;
      } catch (e) { /* pool unreadable: report zeros, never throw into healthz */ }
    }
    return {
      diskMB: Math.round(diskBytes / MB),
      capMB: Math.round(cfg.maxBytes / MB),
      sessions: sessions.size,
      retired: retired.size,
      storeMB: Math.round(storeBytes / MB),
      storeCapMB: Math.round(cfg.storeMaxBytes / MB),
      storeEntries,
      memChunks: cfg.memChunks,
      partials: partials.size,
    };
  }

  return {
    open,
    get,
    serveHttp,
    pull,
    stats,
    release,
    shutdown,
    // A function, not a frozen snapshot: the caller (hub/index.js) reads live settings at log time,
    // mirroring readahead.cfg() so both caches answer the same way.
    cfg: () => Object.assign({}, cfg),
    bounds,
    __test: {
      tickOnce,
      evictNow: evictIfNeeded,
      // The resume anchor, so the regression check can pin the ratio arithmetic (position over duration
      // times served size) without opening a swarm or waiting on a press.
      resumeChunkOf: (s) => resumeTargetChunk(s),
      writeChunk: (s, n, buf, fromKey) => completeChunk(s, n, buf, fromKey),
      // Verification reads the file straight from disk: the in-memory cache must not be able to
      // vouch for bytes the filesystem no longer holds.
      verifyChunk: (s, n) => {
        const rec = s.chunks.get(n);
        if (!rec || rec.state !== 'ok') return false;
        let b;
        try { b = fs.readFileSync(chunkPath(s, n, 'ok')); } catch (e) { return false; }
        return b.length === rec.bytes && sha256Hex(b) === rec.sha;
      },
      invalidate: (s, n) => {
        s.chunks.delete(n);
        s.mem.delete(n);
        try { fs.unlinkSync(chunkPath(s, n, 'ok')); } catch (e) { /* already gone */ }
      },
      sweepOrphans,
      flushManifest: writeManifest,
    },
  };
}

// The fetch ordering plan, pure so the regression check can argue about it without a swarm: given
// where a resumed viewer sits and where live readers stand, which chunks should pump() try first.
// Resume window, then reader urgency, then the historic bottom-up fill - deduped, clamped to the
// file, and stripped of anything already cached. An empty list means "nothing owed right now".
function planFetchOrder(o) {
  const out = [];
  const seen = new Set();
  const done = typeof o.isDone === 'function' ? o.isDone : () => false;
  const last = Number.isFinite(Number(o.lastChunk)) ? Number(o.lastChunk) : Number(o.horizonChunk);
  const add = (n) => {
    n = Math.round(n);
    if (!Number.isFinite(n) || n < 0 || n > last || done(n)) return;
    if (seen.has(n)) return;
    seen.add(n);
    out.push(n);
  };
  const rc = Number.isInteger(o.resumeChunk) ? o.resumeChunk : null;
  if (rc != null) {
    const behind = Math.max(0, Math.round(Number(o.behindChunks) || 0));
    const ahead = Math.max(1, Math.round(Number(o.aheadChunks) || 0));
    for (let n = rc - behind; n <= rc + ahead; n++) add(n);
  }
  const urgent = Math.max(0, Math.round(Number(o.urgentAhead) || 0));
  for (const r of Array.isArray(o.readerChunks) ? o.readerChunks : []) {
    if (!Number.isInteger(r)) continue;
    for (let n = r - 1; n <= r + urgent + 1; n++) add(n);
  }
  const cursor = Number.isInteger(o.cursor) ? o.cursor : 0;
  const horizon = Number.isInteger(o.horizonChunk) ? o.horizonChunk : last;
  for (let n = cursor; n <= horizon; n++) add(n);
  return out;
}

// The product floor, judged outside any session: once every copy has lost the race for the needed
// rate, the question is not which failure came closest but whether any copy can still hold a
// picture. At or above the floor the honest answer is to play the best such copy, marked degraded
// with the rate that earned it; below it, no copy can, and the only promise worth making is a
// later one. Pure, so the hub and this gate argue about the same arithmetic.
function floorVerdict(rates, opts) {
  const floor = Number(opts && opts.floorMbps) > 0 ? Number(opts.floorMbps) : 0.5;
  let best = null;
  for (const r of Array.isArray(rates) ? rates : []) {
    const v = Number(r);
    if (Number.isFinite(v) && v > 0 && v >= floor && (best === null || v > best)) best = v;
  }
  return best === null
    ? { serve: false, degraded: false, measuredKbps: null }
    : { serve: true, degraded: true, measuredKbps: Math.round(best * 1000) };
}

module.exports = { createSegCache, sha256Hex, parseRangeHeader, floorVerdict, planFetchOrder };