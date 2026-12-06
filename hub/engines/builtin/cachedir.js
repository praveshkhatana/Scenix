'use strict';
/*
 * engines/builtin/cachedir.js — where torrent bytes live between plays, and how much of the disk they
 * are allowed to take.
 *
 * Why this exists: "a second play or a seek back is instant" only happens if the pieces of yesterday's
 * film are still on disk, and a hub that never throws anything away eventually fills the volume and takes
 * down the whole product with it — the hub's own library, its database and the engine's cache share a
 * directory tree here. So the cache needs a size cap (ENGINE_MAX_MB) and an eviction order.
 *
 * The eviction key is the file's own access time, newest first, and a torrent being read right now is
 * skipped outright. That is deliberately the same rule stremio-server's engine uses (it sorts its cache
 * by atime descending and skips live engines): the least-recently-touched torrent is the one a viewer is
 * least likely to come back to, and the OS maintains the timestamp for every read we do, so there is no
 * bookkeeping of our own to keep correct across restarts. A cap enforced only on write would let one big
 * season pack evict last week's film entirely; sweeping on a timer keeps room for the next thing.
 *
 * ENGINE_MIN_FREE_MB exists because a percentage of a 1 TB NAS means something very different from 40 GB
 * free on the 120 GB system volume this hub was first run on: the sweep also stops when the volume would
 * drop below the floor, and a torrent that cannot fit gets a per-torrent error instead of a full disk.
 */

const fs = require('fs');
const path = require('path');
const { createHash, randomBytes } = require('crypto');

const util = require('./util');

/** Default cache root: inside the hub's own DATA_DIR, so one uninstall removes the hub and nothing else. */
const DEFAULT_DIR = path.join(
  process.env.DATA_DIR || path.resolve(__dirname, '..', '..', 'data'),
  'engine-cache',
);

const CACHE_DIR = String(process.env.ENGINE_CACHE_DIR || DEFAULT_DIR);
// Stremio's engine defaults to a 2 GiB in-RAM cache and 0 on a phone; on disk we can afford more, but
// the volume a home hub runs on is often the boot volume, so 8 GiB is the default rather than "unlimited".
const MAX_BYTES = Math.max(0, util.num('ENGINE_MAX_MB', 8192)) * 1048576;
// Never let the cache be the thing that fills the volume: leave this much for the hub's database,
// ffmpeg temp files (core/remux.js) and the OS.
const MIN_FREE_BYTES = Math.max(0, util.num('ENGINE_MIN_FREE_MB', 1024)) * 1048576;
// Idle torrents older than this are the first to go; a torrent untouched for a week is not coming back
// tonight, and its pieces are cheap to refetch if it does.
const MAX_AGE_MS = Math.max(3600e3, util.num('ENGINE_MAX_AGE_HOURS', 24 * 14) * 3600e3);
const MAX_INFO_BYTES = 4 * 1024 * 1024;
const INFO_WRAPPER = Buffer.from('d4:info');
const DICT_END = Buffer.from('e');

function dataFile(dir, hash) { return path.join(dir, hash + '.data'); }
function resumeFile(dir, hash) { return path.join(dir, hash + '.resume'); }
function torrentFile(dir, hash) { return path.join(dir, hash + '.torrent'); }

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Allocated disk bytes, including resume and metadata files. Holes in a sparse pack cost no blocks. */
function usage(dir) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return { total: 0, files: [] }; }
  const torrents = new Map();
  for (const ent of entries) {
    const parsed = /^([0-9a-f]{40})\.(data|resume|torrent)$/.exec(ent.name);
    if (!ent.isFile() || !parsed) continue;
    const [, hash, kind] = parsed;
    let st;
    try { st = fs.statSync(path.join(dir, ent.name)); } catch (e) { continue; }
    const torrent = torrents.get(hash) || { file: dataFile(dir, hash), hash, size: 0, atime: 0, mtime: 0 };
    // POSIX stat.blocks uses 512-byte units, independent of the filesystem's I/O block size.
    torrent.size += Number.isFinite(st.blocks) && st.blocks >= 0 ? st.blocks * 512 : st.size;
    if (kind === 'data' || !torrent.atime) {
      torrent.atime = st.atimeMs;
      torrent.mtime = st.mtimeMs;
    }
    torrents.set(hash, torrent);
  }
  const files = [...torrents.values()];
  return { total: files.reduce((total, file) => total + file.size, 0), files };
}

function matchesInfo(hash, info) {
  return Buffer.isBuffer(info) && info.length > 0 && info.length <= MAX_INFO_BYTES
    && createHash('sha1').update(info).digest('hex') === hash;
}

/** Wrap the exact BEP 9 bytes in a .torrent dictionary without re-encoding the hashed payload. */
function saveInfo(dir, hash, info) {
  if (!matchesInfo(hash, info)) return false;
  const file = torrentFile(dir, hash);
  const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temp, Buffer.concat([INFO_WRAPPER, info, DICT_END]), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
    return true;
  } catch (e) {
    try { fs.unlinkSync(temp); } catch (_) { /* no temporary file */ }
    return false;
  }
}

/** Read only our bounded wrapper and validate the exact info bytes before adopting them. */
function readInfo(dir, hash) {
  if (!/^[0-9a-f]{40}$/.test(hash)) return null;
  let fd;
  try {
    fd = fs.openSync(torrentFile(dir, hash), 'r');
    const st = fs.fstatSync(fd);
    const overhead = INFO_WRAPPER.length + DICT_END.length;
    if (!st.isFile() || st.size <= overhead || st.size > MAX_INFO_BYTES + overhead) return null;
    const file = Buffer.allocUnsafe(st.size);
    if (fs.readSync(fd, file, 0, file.length, 0) !== file.length
        || !file.subarray(0, INFO_WRAPPER.length).equals(INFO_WRAPPER)
        || file[file.length - 1] !== DICT_END[0]) return null;
    const info = file.subarray(INFO_WRAPPER.length, -DICT_END.length);
    return matchesInfo(hash, info) ? info : null;
  } catch (e) {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Stamp a cache file's access time to now, so a torrent being played stays newest in the LRU order. */
function touch(dir, hash, when) {
  const f = dataFile(dir, hash);
  const t = when || new Date();
  fs.utimes(f, t, t, () => {}); // fire and forget; a failed touch only affects eviction order
}

/**
 * Delete the coldest cached torrents until the tree fits ENGINE_MAX_MB and the volume keeps
 * ENGINE_MIN_FREE_MB. `isLive` names torrents with a reader right now; those are never removed, because
 * deleting the file under an open read is how a film dies mid-scene.
 * Returns what it removed, for the log line.
 */
function sweep(dir, isLive) {
  const removed = [];
  if (MAX_BYTES <= 0) return removed;
  let u = usage(dir);
  const live = new Set();
  try { for (const h of (isLive ? isLive() : [])) live.add(String(h)); } catch (e) { /* empty set */ }
  // Oldest access first: the cold end of the cache.
  const order = u.files.slice().sort((a, b) => (a.atime - b.atime) || (b.size - a.size));
  const now = Date.now();
  for (const f of order) {
    if (u.total <= MAX_BYTES && freeOk(dir)) break;
    if (live.has(f.hash)) continue;
    const stale = now - f.atime > MAX_AGE_MS;
    if (!stale && u.total <= MAX_BYTES && freeOk(dir)) break;
    removeTorrentFiles(dir, f.hash);
    u.total -= f.size;
    removed.push({ hash: f.hash.slice(0, 12), mb: Math.round(f.size / 1048576), ageMin: Math.round((now - f.atime) / 60000) });
  }
  return removed;
}

/** Free space on the volume holding the cache; true when statfs cannot answer (don't block work). */
function freeOk(dir) {
  if (MIN_FREE_BYTES <= 0) return true;
  try {
    const st = fs.statfsSync(dir);
    return st.bavail * st.bsize >= MIN_FREE_BYTES;
  } catch (e) {
    return true;
  }
}

/** Delete every file this engine wrote for one torrent. */
function removeTorrentFiles(dir, hash) {
  for (const p of [dataFile(dir, hash), resumeFile(dir, hash), torrentFile(dir, hash)]) {
    try { fs.unlinkSync(p); } catch (e) { /* already gone */ }
  }
}

module.exports = {
  CACHE_DIR, MAX_BYTES, MIN_FREE_BYTES, MAX_AGE_MS, DEFAULT_DIR,
  ensureDir, usage, touch, sweep, freeOk, dataFile, resumeFile, torrentFile, removeTorrentFiles, saveInfo, readInfo,
};
