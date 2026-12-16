'use strict';
/**
 * core/thumbcache.js — the hub's cached artwork surface: `GET /app/v1/thumb?u=<url>&w=<maxWidth>`.
 *
 * Why this exists. Addon and meta-provider artwork arrives as raw remote URLs (see core/addons.js
 * `toItem`), so every screen made every client open its own connection to a distant CDN and pull the
 * master copy — a 280 px tile asking for a 1 MB `original`. The fix is the same one the native
 * screens already learned for themselves: ask the publisher for the size the tile actually draws,
 * and keep one copy on this machine so the next request is served from LAN-speed disk instead of
 * from across the internet, by every device in the household.
 *
 * Contract:
 *  - `u`  an http(s) URL of the artwork. `w` the maximum pixel width the caller will display it at
 *         (default 500, clamped 64..1600). Both are advisory except `u`.
 *  - Known publishers get their URL rewritten to the smallest variant that covers `w`, mirroring the
 *     thresholds of the native `BrowseImages.sizedUrl` so a phone, a browser and a television all
 *     agree on what "small" means:
 *      - image.tmdb.org   w154/w185/w342/w500/w780/w1280 tiers; `original` is never fetched.
 *      - *.metahub.space  poster/backdrop/logo small|medium tiers; episodes stills w300|w780.
 *      - upload.wikimedia.org  the hashed `thumb/<w>px-` path instead of the full upload.
 *    Unknown hosts pass through untouched — this endpoint caches, it does not transcode.
 *  - The fetched bytes are stored once under `DATA_DIR/thumbs/<xx>/<sha>.img` (atomic tmp+rename,
 *    the same pattern as the avatar cache). Serving checks magic bytes, never trusts a filename.
 *  - Bounds: one file is stored only up to THUMB_MAX_BYTES (default 2 MB); the whole directory is
 *    swept against THUMB_TOTAL_MB (default 256 MB) every SWEEP_EVERY writes and the oldest files
 *    (by mtime) are removed until the directory fits. Identical concurrent requests share one
 *    upstream fetch. Upstream targets must be public addresses, like the play proxy.
 *
 * Environment knobs: THUMB_MAX_BYTES, THUMB_TOTAL_MB, THUMB_UA.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const crypto = require('crypto');
const dns = require('dns').promises;

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DIR = path.join(DATA_DIR, 'thumbs');
const MAX_ITEM_BYTES = Math.max(64 * 1024, Number(process.env.THUMB_MAX_BYTES || 2 * 1024 * 1024));
const HARD_CAP_BYTES = 8 * 1024 * 1024;              // a body larger than this is streamed, never held
const TOTAL_BUDGET = Math.max(16, Number(process.env.THUMB_TOTAL_MB || 256)) * 1024 * 1024;
const SWEEP_EVERY = 64;                              // writes between budget sweeps
const FETCH_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 5;
const DEFAULT_WIDTH = 500;
const MIN_WIDTH = 64;
const MAX_WIDTH = 1600;
const CACHE_CONTROL = 'public, max-age=86400';
const UA = process.env.THUMB_UA || process.env.ADDON_UA || 'ScenixHub/1.0 (self-hosted media hub)';

try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) { /* a missing directory surfaces on first write */ }

/* --------------------------------------------------------------- publisher tiers */

const RE_TMDB = /(image\.tmdb\.org\/t\/p\/)(w\d+|original)(\/)/i;
const RE_META_POSTER = /(images\.metahub\.space\/poster\/)(small|medium|large)(\/)/i;
const RE_META_BACKDROP = /(images\.metahub\.space\/background\/)(small|medium|large)(\/)/i;
const RE_META_LOGO = /(images\.metahub\.space\/logo\/)(small|medium|large)(\/)/i;
const RE_EPISODE = /(episodes\.metahub\.space\/[^/]+\/\d+\/\d+\/)(w\d+|medium|large)(\.jpg)/i;
const WIKI_HASH = '(?:[0-9a-f]\\/[0-9a-f]{2}\\/)?';
const RE_WIKI_FULL = new RegExp('(upload\\.wikimedia\\.org\\/wikipedia\\/([a-z-]+\\/' + WIKI_HASH + '))([^/?#]+)(\\?[^#]*)?$', 'i');
const RE_WIKI_THUMB = new RegExp('(upload\\.wikimedia\\.org\\/wikipedia\\/([a-z-]+\\/thumb\\/' + WIKI_HASH + '[^/]+\\/))(\\d+)px-', 'i');

function tmdbTier(px) {
  if (px <= 200) return 'w185';
  if (px <= 400) return 'w342';
  if (px <= 620) return 'w500';
  if (px <= 900) return 'w780';
  if (px <= 1500) return 'w1280';
  return 'original';
}

function wikiWidth(isCommons, px) {
  // Mirrors BrowseImages.sizedUrl: fair-use covers on Commons are denser than language-project files.
  if (isCommons) {
    if (px <= 360) return 320;
    if (px <= 700) return 640;
    return 1280;
  }
  return px <= 300 ? 250 : 500;
}

/** Rewrite a known publisher URL to the smallest variant covering `maxW`. Unknown hosts pass through. */
function resizeForKnownHosts(url, maxW) {
  const px = Math.max(1, Math.round(maxW));
  if (RE_TMDB.test(url)) return url.replace(RE_TMDB, (m, head, _tier, tail) => head + tmdbTier(px) + tail);
  if (RE_META_POSTER.test(url)) return url.replace(RE_META_POSTER, (m, head, _tier, tail) => head + (px <= 340 ? 'small' : 'medium') + tail);
  if (RE_META_BACKDROP.test(url)) return url.replace(RE_META_BACKDROP, (m, head, _tier, tail) => head + (px <= 640 ? 'small' : 'medium') + tail);
  if (RE_META_LOGO.test(url)) return url.replace(RE_META_LOGO, (m, head, _tier, tail) => head + (px <= 400 ? 'small' : 'medium') + tail);
  if (RE_EPISODE.test(url)) return url.replace(RE_EPISODE, (m, head, _tier, tail) => head + (px <= 360 ? 'w300' : 'w780') + tail);
  const full = RE_WIKI_FULL.exec(url);
  if (full) {
    const file = full[3];
    if (!file) return url;
    const head = full[1].replace(/^upload\.wikimedia\.org\/wikipedia\//, ''); // e.g. 'commons/a/ab/'
    const slash = head.indexOf('/');
    const lang = slash > 0 ? head.slice(0, slash) : head;
    const rest = slash > 0 ? head.slice(slash + 1) : '';
    const width = wikiWidth(lang.toLowerCase() === 'commons', px);
    const tail = file.toLowerCase().endsWith('.svg') ? '.svg.png' : '';
    const base = url.slice(0, url.indexOf('upload.wikimedia.org'));
    return base + 'upload.wikimedia.org/wikipedia/' + lang + '/thumb/' + rest + file + '/' + width + 'px-' + file + tail + (full[4] || '');
  }
  const thumb = RE_WIKI_THUMB.exec(url);
  if (thumb) {
    // Re-target an existing thumb path to the width this request needs, keeping the same file.
    const langPart = thumb[1].replace(/^upload\.wikimedia\.org\/wikipedia\//, '');
    const lang = langPart.split('/')[0];
    const width = wikiWidth(lang.toLowerCase() === 'commons', px);
    const rest = url.slice(thumb.index + thumb[0].length);
    return url.slice(0, thumb.index) + thumb[1] + width + 'px-' + rest;
  }
  return url;
}

/* --------------------------------------------------------------- storage */

function filePath(key) { return path.join(DIR, key.slice(0, 2), key + '.img'); }

function storeAtomic(key, buf) {
  const dest = filePath(key);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = dest + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, dest);
}

let writesSinceSweep = 0;
let cachedFiles = 0;
let cachedBytes = 0;
let evicted = 0;
let hits = 0;
let misses = 0;
let stores = 0;

/** Walk the shards and remove the oldest files until the directory fits the budget. */
function sweepIfNeeded() {
  if (++writesSinceSweep < SWEEP_EVERY) return;
  writesSinceSweep = 0;
  try {
    const entries = [];
    for (const shard of fs.readdirSync(DIR)) {
      const shardDir = path.join(DIR, shard);
      let st;
      try { st = fs.statSync(shardDir); } catch (e) { continue; }
      if (!st.isDirectory()) continue;
      for (const name of fs.readdirSync(shardDir)) {
        const fp = path.join(shardDir, name);
        let fst;
        try { fst = fs.statSync(fp); } catch (e) { continue; }
        entries.push({ fp, size: fst.size, mtime: fst.mtimeMs });
      }
    }
    cachedFiles = entries.length;
    cachedBytes = entries.reduce((sum, e) => sum + e.size, 0);
    if (cachedBytes <= TOTAL_BUDGET) return;
    entries.sort((a, b) => a.mtime - b.mtime);
    for (const e of entries) {
      if (cachedBytes <= TOTAL_BUDGET) break;
      try { fs.unlinkSync(e.fp); cachedBytes -= e.size; evicted += 1; } catch (err) { /* a locked file waits for the next sweep */ }
    }
  } catch (e) { /* a full or vanished disk must never break a thumbnail request */ }
}

/** Magic-byte sniffing: the stored name carries no extension, so the bytes decide the content type. */
function sniffType(buf, headerType) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 4 && buf[0] === 0x89 && buf.subarray(1, 4).toString('latin1') === 'PNG') return 'image/png';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  const t = String(headerType || '').split(';')[0].trim().toLowerCase();
  return t.startsWith('image/') ? t : (t || 'application/octet-stream');
}

/* --------------------------------------------------------------- fetching */

function ipIsPrivate(ip, family) {
  if (family === 6) {
    const l = String(ip).toLowerCase();
    if (l === '::1') return true;
    if (l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe8')) return true;
    return false;
  }
  const p = String(ip).split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isFinite(n))) return true;
  if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
  if (p[0] === 169 && p[1] === 254) return true;                       // link-local
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;           // RFC1918
  if (p[0] === 192 && p[1] === 168) return true;                       // RFC1918
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;          // carrier-grade NAT
  return false;
}

/** Resolve and refuse non-public targets, the same stance the play proxy takes against its `u`. */
async function assertPublic(url) {
  let host;
  try { host = new URL(url).hostname.replace(/^\[|\]$/g, ''); } catch (e) { throw new Error('bad url'); }
  if (/^[0-9.]+$/.test(host)) {
    if (ipIsPrivate(host, 4)) throw Object.assign(new Error('thumb target refused: address is not a public endpoint'), { code: 'ADDON_URL_BLOCKED' });
    return [{ address: host, family: 4 }];
  }
  let addrs;
  try { addrs = await dns.lookup(host, { all: true }); } catch (e) { throw new Error('thumb target unresolved: ' + host); }
  const pub = addrs.filter((a) => !ipIsPrivate(a.address, a.family));
  if (!pub.length) throw Object.assign(new Error('thumb target refused: address is not a public endpoint'), { code: 'ADDON_URL_BLOCKED' });
  // Order for the socket: a box on a v4-only LAN burns seconds per image when Node picks the v6 record
  // first and the connect then dies ENETUNREACH. Public v4 first, anything else behind it as fallback.
  pub.sort((a, b) => (a.family === 4 ? 0 : 1) - (b.family === 4 ? 0 : 1));
  return pub;
}

function httpGetOnce(url, family) {
  return new Promise((resolve) => {
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.get(url, { headers: { 'User-Agent': UA, Accept: 'image/*,*/*;q=0.8' }, timeout: FETCH_TIMEOUT_MS, family }, (res) => {
      const chunks = [];
      let bytes = 0;
      let overCap = false;
      res.on('data', (c) => {
        if (overCap) return;
        bytes += c.length;
        if (bytes > HARD_CAP_BYTES) { overCap = true; req.destroy(); }
        else chunks.push(c);
      });
      res.on('end', () => resolve({
        statusCode: res.statusCode, headers: res.headers || {}, body: Buffer.concat(chunks),
        truncated: overCap,
      }));
      res.on('error', (e) => resolve({ error: e }));
    });
    req.on('timeout', () => { req.destroy(new Error('upstream timeout after ' + FETCH_TIMEOUT_MS + 'ms')); });
    req.on('error', (e) => resolve({ error: e }));
  });
}

const FAMILY_FALLBACK_CODES = new Set(['ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'ECONNREFUSED', 'ECONNRESET']);

async function fetchImage(url, depth = 0) {
  if (depth > MAX_REDIRECTS) return { error: new Error('too many redirects') };
  let addrs;
  try { addrs = await assertPublic(url); } catch (e) { return { error: e }; }
  const first = addrs[0];
  const alt = addrs.find((a) => a.family !== first.family);
  let got = await httpGetOnce(url, first.family);
  // A refused v6 socket on a v4-only LAN is a routing fact, not a dead publisher: one retry on the other
  // family turns every metahub poster from a stalled first paint into a normal load.
  if (got.error && alt && FAMILY_FALLBACK_CODES.has(got.error.code)) {
    got = await httpGetOnce(url, alt.family);
  }
  if (got.error) return got;
  const loc = got.headers.location;
  if (loc && got.statusCode >= 300 && got.statusCode < 400) {
    let next;
    try { next = new URL(loc, url).toString(); } catch (e) { return got; }
    if (!/^https?:/i.test(next)) return got;
    return fetchImage(next, depth + 1);
  }
  if (!got.truncated && got.statusCode >= 200 && got.statusCode < 300) return got;
  return {
    error: new Error(got.truncated ? 'upstream body exceeded ' + HARD_CAP_BYTES + ' bytes' : 'HTTP ' + got.statusCode),
    statusCode: got.statusCode, headers: got.headers, body: got.body,
  };
}

const inflight = new Map();

async function loadAndStore(url, key, file) {
  const got = await fetchImage(url);
  if (got.error) return got;
  const type = sniffType(got.body, got.headers['content-type']);
  if (type.startsWith('image/') && got.body.length > 0 && got.body.length <= MAX_ITEM_BYTES) {
    try {
      storeAtomic(key, got.body);
      stores += 1;
      sweepIfNeeded();
    } catch (e) { /* a full disk serves this request from memory and skips the copy */ }
    return { statusCode: got.statusCode, contentType: type, body: got.body, cached: true };
  }
  return { statusCode: got.statusCode, contentType: type, body: got.body, cached: false };
}

/* --------------------------------------------------------------- serving */

function replyJson(res, cors, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

async function serve(req, res, u, cors) {
  const target = u.searchParams.get('u');
  if (!target || !/^https?:\/\//i.test(target)) {
    return replyJson(res, cors || {}, 400, { error: 'u must be an http(s) url' });
  }
  let maxW = Number(u.searchParams.get('w'));
  if (!Number.isFinite(maxW) || maxW <= 0) maxW = DEFAULT_WIDTH;
  maxW = Math.min(Math.max(maxW, MIN_WIDTH), MAX_WIDTH);

  const finalUrl = resizeForKnownHosts(target, maxW);
  const key = crypto.createHash('sha256').update(finalUrl).digest('hex');
  const file = filePath(key);
  const etag = 'W/"' + key.slice(0, 20) + '"';

  let cachedBuf = null;
  try { cachedBuf = fs.readFileSync(file); } catch (e) { /* a miss is normal on first sight */ }
  if (cachedBuf && cachedBuf.length) {
    hits += 1;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ...cors, ETag: etag, 'Cache-Control': CACHE_CONTROL });
      return res.end();
    }
    res.writeHead(200, {
      ...cors,
      'Content-Type': sniffType(cachedBuf, ''),
      'Content-Length': cachedBuf.length,
      ETag: etag,
      'Cache-Control': CACHE_CONTROL,
    });
    return res.end(cachedBuf);
  }
  misses += 1;

  // One upstream fetch per URL no matter how many tiles ask at once.
  let pending = inflight.get(key);
  if (!pending) {
    pending = loadAndStore(finalUrl, key, file);
    inflight.set(key, pending);
    pending.then(() => inflight.delete(key), () => inflight.delete(key));
  }
  const got = await pending;
  if (got.error) {
    const blocked = got.error.code === 'ADDON_URL_BLOCKED';
    return replyJson(res, cors || {}, blocked ? 403 : 502, {
      error: blocked ? 'thumb target refused' : 'thumbnail fetch failed',
      detail: String(got.error.message || got.error),
    });
  }
  const headers = {
    ...cors,
    'Content-Type': got.contentType,
    'Content-Length': got.body.length,
  };
  if (got.cached) {
    headers.ETag = etag;
    headers['Cache-Control'] = CACHE_CONTROL;
  } else {
    headers['Cache-Control'] = 'no-store';
  }
  res.writeHead(got.statusCode || 200, headers);
  res.end(got.body);
}

/* --------------------------------------------------------------- prewarming */

// Screens that already hold a tile list know which pictures are about to matter. Fetching those bytes
// here, in small batches behind the same single-flight map serve() uses, turns every later tile tap from
// a cold upstream round trip into a LAN-speed cache hit. Rate-limited and capped: a keystroke-heavy
// search must not queue hundreds of images ahead of the ones on screen.
const WARM_GAP_MS = 20000;
const WARM_CALL_CAP = 24;
const WARM_QUEUE_MAX = 160;
const WARM_WIDTH = 500;          // the width shelf tiles ask for through imageUrl(); keeps keys aligned
let lastWarmAt = 0;
let warmQueued = 0;

async function warmPosters(items, width = WARM_WIDTH) {
  try {
    const now = Date.now();
    if (now - lastWarmAt < WARM_GAP_MS || warmQueued > WARM_QUEUE_MAX) return;
    // The clock moves only when this call actually queued work. Empty shelves - which tonight's drought
    // produces every few seconds - used to spend the whole rate-limit window, so the search screen that
    // follows was always gated just as its tiles needed pictures.
    const jobs = [];
    for (const it of Array.isArray(items) ? items : [items]) {
      const src = it && it.poster;
      if (!src || !/^https?:\/\//i.test(String(src))) continue;
      const finalUrl = resizeForKnownHosts(String(src), width);
      const key = crypto.createHash('sha256').update(finalUrl).digest('hex');
      let cached = false;
      try { fs.accessSync(filePath(key)); cached = true; } catch (e) { /* a miss is the point */ }
      if (cached || inflight.has(key)) continue;
      jobs.push({ url: finalUrl, key, file: filePath(key) });
      if (jobs.length >= WARM_CALL_CAP) break;
    }
    if (!jobs.length) return;
    lastWarmAt = now;
    warmQueued += jobs.length;
    let fetched = 0;
    let failed = 0;
    const queue = jobs.slice();
    const worker = async () => {
      while (queue.length) {
        const job = queue.shift();
        try { fs.accessSync(job.file); continue; } catch (e) { /* fetch it below */ }
        if (inflight.has(job.key)) continue;
        const pending = loadAndStore(job.url, job.key, job.file);
        inflight.set(job.key, pending);
        const got = await pending.catch(() => null);
        inflight.delete(job.key);
        if (got && !got.error) fetched += 1;
        else failed += 1;
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
    warmQueued -= jobs.length;
    if (fetched) console.log(`THUMB WARM fetched=${fetched} failed=${failed} width=${width}`);
  } catch (e) { console.log('THUMB WARM failed: ' + (e && e.message ? e.message : String(e))); }
}

function status() {
  return {
    files: cachedFiles,
    bytes: cachedBytes,
    budgetBytes: TOTAL_BUDGET,
    maxItemBytes: MAX_ITEM_BYTES,
    hits, misses, stores, evicted,
    inflight: inflight.size,
  };
}

module.exports = { serve, status, resizeForKnownHosts, warmPosters };