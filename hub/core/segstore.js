'use strict';
/*
 * core/segstore.js - the TIER-F recall pool: a bounded, content-addressed segment store that outlives
 * the play session that filled it.
 *
 * WHY this exists next to core/segcache.js:
 *
 *   segcache answers one play press well - chunks fetched from several copies, checksummed, durably
 *   renamed. But its directory is keyed by the TOKEN of that press, and a press mints a fresh token,
 *   so a second viewing of the same title starts from an empty slate even though this box already held
 *   every byte of it yesterday. The household hub IS the cache owner: repeated viewing should be
 *   instant and swarm-independent, with no account and no payment anywhere in the path.
 *
 *   This file is that memory. It stores finished segments under a CONTENT key - an engine seat's
 *   `h:<hash>:<fileId>` (an info hash names content, so the key is honest by construction) or, for a
 *   plain http seat, a hash of its stable URL spine (scheme+host+path, query and fragment stripped,
 *   because a signed query dies with the press but the path is the file's name). segcache seeds a new
 *   session from the pool and mirrors every chunk it completes into it.
 *
 *   Bounds, because a hub's disk is not free either:
 *   - total bytes capped (the caller passes maxBytes); least-recently-ACCESSED entries are evicted
 *     first, and an entry a live session is seeding from is pinned and skipped until it releases;
 *   - the census at boot recounts from the filesystem, so a crash between a write and an accounting
 *     update cannot inflate the cap forever (same doctrine as segcache's orphan sweep);
 *   - every chunk file is written as <n>.part then renamed <n>.ok only once its bytes are whole, and
 *     a read verifies the recorded length before handing bytes out.
 *
 * Privacy: what is persisted is a content key, chunk indexes, byte lengths and sha256 digests - no
 * viewer identity, no titles, no tokens beyond what the URL spine already implies. Enough to serve the
 * same bytes faster, nothing that names a person.
 *
 * No npm: fs/path/crypto only. Nothing here throws into a caller's hot path: a store that cannot be
 * read is a miss, and the session keeps its own local copy either way.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Filesystem-safe directory name for any content key: readable prefix plus a short digest so two
// long keys cannot collide on their trimmed prefix.
function safeKeyName(key) {
  const base = String(key).replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 48);
  return base + '-' + crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 12);
}

function createSegStore(opts) {
  opts = opts || {};
  const log = typeof opts.log === 'function' ? opts.log : function () {};
  const dir = String(opts.dir);
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : 1024 * 1024 * 1024;

  let bytes = 0;                       // accounted size of every .ok file in the pool
  const entries = new Map();           // contentKey -> entry

  function entryDir(e) { return path.join(dir, e.name); }
  function metaPath(e) { return path.join(entryDir(e), 'meta.json'); }

  function newEntry(key) {
    const e = {
      key,
      name: safeKeyName(key),
      fileSize: null,
      chunkBytes: 0,
      chunks: new Map(),               // n -> { sha, bytes }
      refs: 0,                         // live sessions seeding from this entry
      tracked: 0,                      // bytes this entry contributes to `bytes`
      lastAccessAt: Date.now(),
      createdAt: Date.now(),
    };
    entries.set(key, e);
    return e;
  }

  function writeMeta(e) {
    try {
      fs.mkdirSync(entryDir(e), { recursive: true });
      const obj = {
        v: 1,
        key: e.key,
        fileSize: e.fileSize,
        chunkBytes: e.chunkBytes,
        createdAt: e.createdAt,
        updatedAt: Date.now(),
        chunks: {},
      };
      for (const ent of e.chunks) obj.chunks[String(ent[0])] = { sha: ent[1].sha, bytes: ent[1].bytes };
      const tmp = metaPath(e) + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj));
      fs.renameSync(tmp, metaPath(e));
    } catch (err) {
      log('SEGSTORE META FAIL', String(e.key).slice(0, 24), err.message);
    }
  }

  function readMetaInto(e) {
    try {
      const m = JSON.parse(fs.readFileSync(metaPath(e), 'utf8'));
      if (Number(m.fileSize) > 0) e.fileSize = Number(m.fileSize);
      if (Number(m.chunkBytes) > 0) e.chunkBytes = Number(m.chunkBytes);
      // Recency survives a restart: without this every rebuilt entry carries Date.now() and the
      // boot enforceCap below evicts in directory order, not least-recently-used order.
      if (Number(m.updatedAt) > 0) e.lastAccessAt = Number(m.updatedAt);
      for (const k of Object.keys(m.chunks || {})) {
        const rec = m.chunks[k];
        e.chunks.set(Number(k), { sha: String(rec.sha || ''), bytes: Number(rec.bytes) || 0 });
      }
    } catch (err) { /* no meta: the directory may still hold usable .ok files */ }
  }

  // Boot census: recount every .ok file from the filesystem and drop entries whose directory is gone.
  // Mirrors segcache's sweepOrphans doctrine: the filesystem is authoritative, counters are hints.
  function census() {
    let total = 0;
    let kept = 0;
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { return { total: 0, entries: 0 }; }
    for (const name of names) {
      const d = path.join(dir, name);
      let st;
      try { st = fs.statSync(d); } catch (e) { continue; }
      if (!st.isDirectory()) continue;
      let files;
      try { files = fs.readdirSync(d); } catch (e) { continue; }
      let entryBytes = 0;
      let chunkCount = 0;
      for (const f of files) {
        if (!/\.ok$/.test(f)) continue;
        let fst;
        try { fst = fs.statSync(path.join(d, f)); } catch (e) { continue; }
        entryBytes += fst.size;
        chunkCount++;
      }
      if (chunkCount === 0) continue; // nothing whole survived: forget the entry
      total += entryBytes;
      kept++;
      // Rebuild the in-memory index from disk. Keys are recovered from meta when present; when the
      // meta is unreadable the entry still counts toward the cap and can be re-read by chunk index.
      const e = newEntry(name);
      e.name = name;
      readMetaInto(e);
      e.tracked = entryBytes;
      e.key = (function () {
        try { return JSON.parse(fs.readFileSync(metaPath(e), 'utf8')).key || name; } catch (err) { return name; }
      })();
      if (!entries.has(e.key) || entries.get(e.key) !== e) entries.set(e.key, e);
    }
    bytes = total;
    log('SEGSTORE CENSUS', 'entries=' + kept, 'bytes=' + (total / 1048576).toFixed(1) + 'MB',
      'cap=' + (maxBytes / 1048576).toFixed(0) + 'MB');
    return { total, entries: kept };
  }

  function enforceCap() {
    if (bytes <= maxBytes) return 0;
    let freed = 0;
    const victims = Array.from(entries.values())
      .filter((e) => e.refs === 0)
      .sort((a, b) => a.lastAccessAt - b.lastAccessAt);
    for (const v of victims) {
      if (bytes <= maxBytes * 0.9) break;
      try { fs.rmSync(entryDir(v), { recursive: true, force: true }); } catch (e) { /* next put retries */ }
      bytes -= v.tracked;
      freed += v.tracked;
      entries.delete(v.key);
      log('SEGSTORE EVICT', String(v.key).slice(0, 24), 'freed ' + (v.tracked / 1048576).toFixed(1) + 'MB',
        'pool=' + (bytes / 1048576).toFixed(0) + 'MB');
    }
    return freed;
  }

  function touch(e) { e.lastAccessAt = Date.now(); }

  // ---- public surface -------------------------------------------------------

  function lookup(key) {
    const e = entries.get(String(key));
    if (!e) return null;
    touch(e);
    return { key: e.key, fileSize: e.fileSize, chunkBytes: e.chunkBytes, chunks: e.chunks };
  }

  function readChunk(key, n) {
    const e = entries.get(String(key));
    if (!e) return null;
    const rec = e.chunks.get(n);
    if (!rec) return null;
    try {
      const b = fs.readFileSync(path.join(entryDir(e), n + '.ok'));
      if (b.length !== rec.bytes) return null; // short or grown: the pool forgot honestly
      touch(e);
      return b;
    } catch (err) {
      return null;
    }
  }

  function putChunk(key, n, buf, meta) {
    meta = meta || {};
    const k = String(key);
    let e = entries.get(k);
    const fresh = !e;
    if (!e) {
      e = newEntry(k);
      try { fs.mkdirSync(entryDir(e), { recursive: true }); } catch (err) { return false; }
    }
    if (Number(meta.fileSize) > 0) e.fileSize = Number(meta.fileSize);
    if (Number(meta.chunkBytes) > 0) e.chunkBytes = Number(meta.chunkBytes);
    const sha = sha256Hex(buf);
    const part = path.join(entryDir(e), n + '.part');
    const ok = path.join(entryDir(e), n + '.ok');
    try {
      fs.writeFileSync(part, buf);
      fs.renameSync(part, ok);
    } catch (err) {
      log('SEGSTORE WRITE FAIL', k.slice(0, 24), 'n=' + n, err.message);
      try { fs.unlinkSync(part); } catch (err2) { /* next sweep */ }
      return false;
    }
    const prev = e.chunks.get(n);
    e.chunks.set(n, { sha, bytes: buf.length });
    if (prev) bytes -= prev.bytes;
    bytes += buf.length;
    e.tracked += buf.length - (prev ? prev.bytes : 0);
    touch(e);
    writeMeta(e);
    if (fresh) log('SEGSTORE ENTRY', k.slice(0, 24), 'started');
    enforceCap();
    return true;
  }

  function pin(key) {
    const e = entries.get(String(key));
    if (e) { e.refs++; touch(e); return true; }
    return false;
  }

  function unpin(key) {
    const e = entries.get(String(key));
    if (e && e.refs > 0) e.refs--;
  }

  function stats() {
    return {
      dir,
      bytes,
      maxBytes,
      entries: Array.from(entries.values()).map((e) => ({
        key: e.key, chunks: e.chunks.size, bytes: e.tracked,
        pinned: e.refs > 0, lastAccessAt: e.lastAccessAt,
      })),
    };
  }

  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* census handles a missing dir */ }
  census();
  // A pool left over its cap by a crash, or simply idle since the cap was lowered, never corrects
  // itself: enforceCap only ran when a new chunk arrived. Counting bytes at boot without acting on
  // them leaves the disk over cap until the next press. Enforce now; pinned entries are respected.
  enforceCap();

  return { lookup, readChunk, putChunk, pin, unpin, census, stats, enforceCap };
}

module.exports = { createSegStore, safeKeyName };