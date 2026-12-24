/* scenix dev-hub - offline playback test double. Owner: this file, for the wire
   routes listed below ONLY. The household hub core (hub/index.js on the box) owns
   the real catalog/negotiation logic; this process exists because that box sleeps
   between sessions while every shell-web surface still needs a live hub to prove
   itself against: the profile gate, home rails, detail meta, and above all the
   PLAYER tier, which mounts a real <video> only when POST /app/v1/play answers
   with a copy (the fixture tier is a scripted session with no video element).

   Routes owned here:
     GET  /healthz            -> 200 healthy marker (probe door, same-origin)
     POST /app/v1/play        -> one copy pointing at the bundled sample clip
     GET  /media/clip.mp4     -> the sample clip WITH byte-range support (206),
                                 which is what makes mid-copy seeks observable
     everything else          -> transparent proxy to the upstream hub (default
                                 http://127.0.0.1:8788), forwarded WITHOUT an
                                 Origin header so CSRF posture stays neutral

   Static files are served from the repository root so the whole web shell loads
   from one origin and the /healthz probe hits this server, not the upstream.

   The clip is the public Big Buck Bunny sample (~10s) from w3schools. It
   downloads once into the OS temp dir and is cached there; with no network the
   play door answers 503 with an honest error instead of pretending a copy
   exists. (googleapis' bucket answers 403 to bare node fetch from this box,
   measured r248 - w3schools serves the same job with a plain 200.)
*/
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PORT = Number(process.env.DEVHUB_PORT || 8901);
const UPSTREAM = process.env.DEVHUB_UPSTREAM || 'http://127.0.0.1:8788';
const CLIP_URL = 'https://www.w3schools.com/html/mov_bbb.mp4';
const CLIP_DIR = path.join(os.tmpdir(), 'scenix-dev-hub');
const CLIP_PATH = path.join(CLIP_DIR, 'mov-bbb.mp4');
/* Verified against video.duration at r248 (10.026667s); kept as a literal so
   the pre-metadata clock in the shell never invents a second truth source for
   the same clip. */
const CLIP_DURATION_MS = 10027;
/* Optional byte-rate ceiling for the media door (kilobytes per second). With
   it set, /media answers drip bytes instead of the whole body, which is how
   the shell's starve voices (waiting -> Buffering -> 3s -> Stalled) get proven
   offline: a 48 kB/s ceiling on a ~788 kB clip delivers slower than playback
   consumes, so the engine MUST starve mid-copy. Default 0 = unrestricted. */
const MEDIA_KBPS = Number(process.env.DEVHUB_KBPS || 0);

/* Global byte pacer. A <video> element opens SEVERAL parallel range requests
   for one copy; a per-request drip would multiply into a faster pipe than the
   ceiling we promised. One shared tick hands out the MEDIA_KBPS budget across
   every live media response, so the aggregate rate - not each connection's -
   is the honest slow-wire the shell's starve voices must survive. */
const PACE_TICK_MS = 50;
const pacers = new Set();
let paceTimer = null;
function paceStopIfIdle() {
  if (!pacers.size && paceTimer) {
    clearInterval(paceTimer);
    paceTimer = null;
  }
}
function paceFinish(p) {
  const wasLive = pacers.delete(p);
  if (!wasLive || p.ended) return;
  p.ended = true;
  try { p.res.end(); } catch { /* client hung up mid-stream */ }
  /* r254: name the delivered span, not the requested one. A browser cancelling
     a speculative range used to log its full slice bounds as if transferred,
     which made a 1.3s cancel look like a 788kB delivery on a 30kBps wire. */
  const got = Math.min(p.off, p.slice.length);
  const state = p.off >= p.slice.length ? 'complete' : 'cancelled-at';
  console.log(`[dev-hub] media ${p.status} throttled ${MEDIA_KBPS}kBps bytes=${p.start}-${p.start + got - 1} of ${p.start}-${p.end} ${state} in ${Date.now() - p.t0}ms`);
  paceStopIfIdle();
}
function pacePump() {
  /* r254: the budget is AGGREGATE, as the header comment above promises - one
     tick splits it evenly across every live response so N parallel range
     requests still sum to MEDIA_KBPS. Handing each pacer the full chunk made
     the pipe N times faster than the ceiling the starve voices must survive
     (measured 45.9kBps aggregate from two connections on a 30kBps double).
     Leftover bytes past an even split go to the first pacers one byte at a
     time; a pacer that would receive zero bytes this tick simply waits for
     the next, which keeps fairness when many responses are live at once. */
  const budget = Math.max(512, Math.round((MEDIA_KBPS * 1024 * PACE_TICK_MS) / 1000));
  const live = Array.from(pacers);
  if (!live.length) { paceStopIfIdle(); return; }
  const share = Math.floor(budget / live.length);
  let spare = budget - share * live.length;
  for (const p of live) {
    if (p.off >= p.slice.length) { paceFinish(p); continue; }
    let n = share;
    if (spare > 0) { n += 1; spare -= 1; }
    if (n === 0) continue; /* starved this tick; the others carry the budget */
    const w = Math.min(n, p.slice.length - p.off);
    try { p.res.write(p.slice.subarray(p.off, p.off + w)); } catch { /* closed underneath us */ }
    p.off += w;
    if (p.off >= p.slice.length) paceFinish(p);
  }
  paceStopIfIdle();
}
function paceStart(p) {
  pacers.add(p);
  if (!paceTimer) paceTimer = setInterval(pacePump, PACE_TICK_MS);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webmanifest': 'application/manifest+json',
};

/* The whole clip lives in one Buffer: it is sub-megabyte, and the throttle
   below needs random access into the bytes to serve ranged drips. */
let clipPromise = null;
async function ensureClip() {
  if (!clipPromise) {
    clipPromise = (async () => {
      if (fs.existsSync(CLIP_PATH)) {
        const buf = await fsp.readFile(CLIP_PATH);
        return { size: buf.length, buf };
      }
      await fsp.mkdir(CLIP_DIR, { recursive: true });
      console.log('[dev-hub] sample clip absent - fetching once:', CLIP_URL);
      const res = await fetch(CLIP_URL);
      if (!res.ok) throw new Error(`clip fetch ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      await fsp.writeFile(CLIP_PATH, buf);
      console.log('[dev-hub] cached clip at', CLIP_PATH, buf.length, 'bytes');
      return { size: buf.length, buf };
    })().catch((err) => {
      /* A failed download must not poison the cache slot forever. */
      clipPromise = null;
      throw err;
    });
  }
  return clipPromise;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function sendStatic(res, pathname) {
  const rel = decodeURIComponent(pathname).replace(/^\/+/, '');
  const abs = path.join(ROOT, rel);
  if (!abs.replaceAll('\\', '/').startsWith(ROOT.replaceAll('\\', '/') + '/')) {
    sendJson(res, 403, { error: 'outside repo root' });
    return;
  }
  fs.stat(abs, (err, st) => {
    if (err || !st.isFile()) {
      sendJson(res, 404, { error: 'not found', pathname });
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
      'content-length': st.size,
      'cache-control': 'no-store',
    });
    fs.createReadStream(abs).pipe(res);
  });
}

/* Byte-range serving: chromium needs 206 responses to seek inside a media file
   without walking the whole body. Single-range requests only, which is all a
   <video> element ever asks for. With MEDIA_KBPS set the slice leaves in paced
   writes (test-double pacing, backpressure ignored on purpose) so the client
   sees a slow wire; unrestricted mode hands the slice over in one write. */
function sendClip(req, res) {
  const t0 = Date.now();
  ensureClip()
    .then(({ size, buf }) => {
      const range = req.headers.range || '';
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      const base = {
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
      };
      let start = 0;
      let end = size - 1;
      let status = 200;
      if (m && (m[1] || m[2])) {
        if (m[1]) start = Number(m[1]);
        if (m[2]) end = Math.min(Number(m[2]), size - 1);
        if (start > end || start >= size) {
          res.writeHead(416, { 'content-range': `bytes */${size}` });
          res.end();
          return;
        }
        status = 206;
        base['content-range'] = `bytes ${start}-${end}/${size}`;
      }
      const length = end - start + 1;
      res.writeHead(status, Object.assign(base, { 'content-length': length }));
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const slice = buf.subarray(start, end + 1);
      if (!MEDIA_KBPS) {
        console.log(`[dev-hub] media ${status} bytes=${start}-${end} of ${size} in ${Date.now() - t0}ms`);
        res.end(slice);
        return;
      }
      const pacer = { res, slice, off: 0, status, start, end, t0, ended: false };
      res.on('close', () => paceFinish(pacer));
      paceStart(pacer);
    })
    .catch(() => {
      sendJson(res, 503, { error: 'sample clip unavailable - dev-hub has no network and no cached copy' });
    });
}

/* Upstream proxy for every route this double does not own. fetch sends no Origin
   header, so the upstream CSRF rule (explicit Origin -> 403) sees a neutral caller. */
function proxy(req, res) {
  const target = UPSTREAM + req.url;
  const t0 = Date.now();
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    try {
      const init = { method: req.method, redirect: 'manual' };
      if (chunks.length) init.body = Buffer.concat(chunks);
      const ct = req.headers['content-type'];
      if (ct) init.headers = { 'content-type': ct };
      const up = await fetch(target, init);
      const buf = Buffer.from(await up.arrayBuffer());
      const headers = { 'cache-control': 'no-store' };
      const cth = up.headers.get('content-type');
      if (cth) headers['content-type'] = cth;
      res.writeHead(up.status, Object.assign(headers, { 'content-length': buf.length }));
      console.log(`[dev-hub] proxy ${req.method} ${req.url} -> ${up.status} in ${Date.now() - t0}ms`);
      res.end(buf);
    } catch (err) {
      console.log(`[dev-hub] proxy ${req.url} FAILED: ${err.message}`);
      sendJson(res, 502, { error: 'upstream unreachable', detail: String(err && err.message) });
    }
  });
}

/* r309 root fix: four hub paths carry VIDEO BYTES, not JSON - /app/v1/buffer
   (engine ranges), /app/v1/proxy (addon urls through the hub), /app/v1/remux
   (ffmpeg container rewrap) and /app/v1/subtitle (burned cue tracks). proxy()
   buffers whole bodies, which for these doors would hold an entire swarm copy
   in memory before the first byte reaches the element, and the route cache
   below would pin that copy under a token key. So these paths stream instead:
   Range rides through on the way up, status and content headers ride through
   on the way down, the body pipes straight across, and a client close aborts
   the upstream fetch so the hub can reap its ffmpeg child the moment the
   viewer walks away. content-length is deliberately NOT forwarded: node fetch
   may transparently decode the body, and a lying length breaks range seeking.
   No cache entry ever touches these paths. */
const STREAM_DOORS = ['/app/v1/buffer', '/app/v1/proxy', '/app/v1/remux', '/app/v1/subtitle'];
function streamProxy(req, res) {
  const target = UPSTREAM + req.url;
  const t0 = Date.now();
  let firstByte = 0;
  const ctrl = new AbortController();
  const onClose = () => ctrl.abort();
  res.on('close', onClose);
  const init = { method: req.method, redirect: 'manual', signal: ctrl.signal };
  const fwd = {};
  const range = req.headers.range;
  if (range) fwd.range = range;
  if (Object.keys(fwd).length) init.headers = fwd;
  fetch(target, init).then((up) => {
    firstByte = Date.now() - t0;
    const headers = { 'cache-control': 'no-store' };
    for (const h of ['content-type', 'content-range', 'accept-ranges', 'retry-after']) {
      const v = up.headers.get(h);
      if (v != null) headers[h] = v;
    }
    res.writeHead(up.status, headers);
    console.log(`[dev-hub] stream ${req.method} ${req.url} -> ${up.status} first-byte ${firstByte}ms`);
    if (!up.body) {
      res.end();
      return;
    }
    const reader = up.body.getReader();
    const pump = () => reader.read().then(({ done, value }) => {
      if (done || res.writableEnded) {
        res.end();
        return;
      }
      res.write(value);
      return pump();
    }).catch(() => {
      if (!res.writableEnded) res.end();
    });
    pump();
  }).catch((err) => {
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    console.log(`[dev-hub] stream ${req.url} FAILED: ${err.message}`);
    sendJson(res, 502, { error: 'upstream unreachable', detail: String(err && err.message) });
  }).finally(() => res.removeListener('close', onClose));
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

/* r290: /healthz is also the settings screen's deep-document door - settings.js
   reads hub identity, addon census, gateway, debrid and cache rows from it - but
   the upstream census can take tens of seconds to assemble. Serving that per
   request blows every reader's short budget; answering with a fast stub instead
   carries none of those fields, which painted "unnamed hub, 0 addons" beside a
   perfectly healthy hub. Keep a background mirror on an interval: readers get
   the upstream document instantly, staleness stays bounded by HEALTH_MIRROR_MS,
   and until the first fetch lands the old stub still answers so the probe door
   never hangs on a cold upstream. */
const HEALTH_MIRROR_MS = 15000;
let healthMirror = null;
async function refreshHealthMirror() {
  try {
    const res = await fetch(`${UPSTREAM}/healthz`, { signal: AbortSignal.timeout(45000) });
    if (!res.ok) return;
    const doc = await res.json();
    if (doc && typeof doc === 'object') healthMirror = doc;
  } catch {
    /* keep the previous mirror; the stub covers a cold start */
  }
}
setInterval(refreshHealthMirror, HEALTH_MIRROR_MS).unref();
refreshHealthMirror();

/* r291: the same cold-upstream disease reaches content routes. Upstream assembles
   /app/v1/search in tens of seconds when cold (measured 27s), while every client
   budget above this line dies far sooner (the shell's search leg allows 8s), so
   the first visitor of any question eats a null and the wall never upgrades.
   Stale-while-revalidate turns the double into the warming layer: a fresh entry
   serves instantly, a stale entry serves instantly AND refreshes behind the
   answer, a cold miss holds ONE shared flight open past every client budget so
   the slowest caller warms the route for everybody after it. In-flight dedupe
   means a late re-ask joins the original flight instead of stacking load. */
const ROUTE_TTL_MS = 120000;
const ROUTE_BUDGET_MS = 45000;
const routeCache = new Map();
const routeFlights = new Map();
async function upstreamGet(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(ROUTE_BUDGET_MS) });
  const buf = Buffer.from(await res.arrayBuffer());
  const cth = res.headers.get('content-type');
  return { status: res.status, contentType: cth, buf };
}
function storeRoute(key, entry) {
  routeCache.set(key, { at: Date.now(), entry });
  return entry;
}
function routeFlight(key) {
  let flight = routeFlights.get(key);
  if (flight) return flight;
  flight = upstreamGet(UPSTREAM + key)
    .then((entry) => storeRoute(key, entry))
    .catch((err) => {
      routeFlights.delete(key);
      throw err;
    });
  /* r302: .finally() HANDS BACK A NEW PROMISE that re-rejects when flight
     rejects, and nobody was listening to that child - so every upstream
     failure (cold miss with the box asleep, a stale refresh while the hub
     restarted) surfaced as one unhandled rejection and killed the whole
     double, static files included. The bookkeeping child now swallows its
     own rejection; callers keep handling `flight` themselves, unchanged. */
  flight.finally(() => routeFlights.delete(key)).catch(() => {});
  routeFlights.set(key, flight);
  return flight;
}
function serveEntry(res, entry, tag) {
  const headers = { 'cache-control': 'no-store', 'x-devhub-cache': tag };
  if (entry.contentType) headers['content-type'] = entry.contentType;
  res.writeHead(entry.status, Object.assign(headers, { 'content-length': entry.buf.length }));
  res.end(entry.buf);
}
async function cachedProxy(req, res) {
  if (req.method !== 'GET') return proxy(req, res);
  const key = req.url;
  const t0 = Date.now();
  const hit = routeCache.get(key);
  if (hit && Date.now() - hit.at < ROUTE_TTL_MS) {
    serveEntry(res, hit.entry, 'fresh');
    console.log(`[dev-hub] cache ${key} fresh (${Date.now() - t0}ms)`);
    return;
  }
  if (hit) {
    serveEntry(res, hit.entry, 'stale');
    console.log(`[dev-hub] cache ${key} stale-served, refreshing (${Date.now() - t0}ms)`);
    routeFlight(key).catch(() => {});
    return;
  }
  try {
    const entry = await routeFlight(key);
    serveEntry(res, entry, 'cold');
    console.log(`[dev-hub] cache ${key} cold-miss warmed (${Date.now() - t0}ms)`);
  } catch (err) {
    console.log(`[dev-hub] cache ${key} FAILED: ${err.message}`);
    sendJson(res, 502, { error: 'upstream unreachable', detail: String(err && err.message) });
  }
}
/* Boot-time keep-warm: the home rails are the first thing any visitor sees, so
   their coldest assembly should happen here, unsolicited, before anyone asks. */
routeFlight('/app/v1/home').catch(() => {});

/* r302: an async listener that throws escapes into the unhandled-rejection
   lane just like any orphaned promise - a client aborting mid-body would
   take readBody down with it. Keep the listener SYNC at the edge and give
   the async body one owner that answers 500 instead of dying. */
async function route(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  const t0 = Date.now();
  const done = (line) => console.log(`[dev-hub] ${req.method} ${p} ${line} (${Date.now() - t0}ms)`);

  if (p === '/healthz') {
    if (healthMirror) {
      sendJson(res, 200, healthMirror);
      done('200 mirrored');
      return;
    }
    sendJson(res, 200, { ok: true, software: 'scenix-dev-hub', upstream: UPSTREAM });
    done('200 stub');
    return;
  }
  /* r309: the hardcoded big-buck-bunny answer that used to live here is gone.
     POST /app/v1/play and /app/v1/switch now reach the REAL hub through
     proxy() - cachedProxy sends every non-GET straight there, uncacheable by
     construction, so a cold engine's 503-warming travels with its own body and
     the client's retry budget decides when to give up. The lab clip keeps its
     own door at /media/clip.mp4 for the starve proofs; nothing else claimed it. */
  if (p.startsWith('/media/') && (req.method === 'GET' || req.method === 'HEAD')) {
    sendClip(req, res);
    return;
  }
  if (STREAM_DOORS.includes(p)) {
    streamProxy(req, res);
    return;
  }
  if (p.startsWith('/app/v1/')) {
    cachedProxy(req, res);
    return;
  }
  if (req.method === 'GET') {
    sendStatic(res, p);
    return;
  }
  sendJson(res, 405, { error: 'method not allowed' });
  done('405');
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    console.log(`[dev-hub] ${req.method} ${req.url} HANDLER FAILED: ${err && err.message}`);
    if (!res.headersSent) sendJson(res, 500, { error: 'dev-hub route failed', detail: String((err && err.message) || err) });
    else { try { res.end(); } catch { /* socket already gone */ } }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[dev-hub] listening on http://127.0.0.1:${PORT} upstream=${UPSTREAM} root=${ROOT}`);
});
