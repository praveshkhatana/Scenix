'use strict';
/*
 * core/probe.js — has this URL ACTUALLY been touched, and how fast did it answer?
 *
 * Everything else in this hub ranks sources from metadata: a label that says 1080p, a size, a language,
 * a seeder emoji. Metadata is a promise. The viewer is the only thing that ever found out whether a link
 * was alive, which is why the complaint was "look around multiple links before playing anything" and "so
 * much buffering all the place". A community app this household likes solves it by checking the stream
 * before handing it over (its API has /api/stream AND /api/stream/check, and it names its sources with
 * codenames so the player can retry a different one). This module is the hub's version of that check.
 *
 * One probe = a ranged GET of the first few hundred KB, aborted the moment the budget is spent:
 *   { ok, status, latencyMs, bytes, kbps, rateReliable, rateFloor, contentType, seekable, error, checkedAt }
 * `latencyMs` is time-to-first-byte (what the player waits before anything is on screen) and `kbps` is
 * the rate measured while reading those bytes (what decides whether playback stalls). Both are the
 * numbers the viewer feels; a source that answers in 200 ms at 6 Mbps is worth more than a "bigger"
 * file that answers in 4 s at 0.4 Mbps, and now the ranking rule can know that.
 *
 * What `kbps` is allowed to mean, because dividing bytes by a millisecond is how nonsense gets made:
 *   - `rateReliable: true` — the sample was either timed over a window of PROBE_MIN_SAMPLE_MS or more,
 *     or the entire requested sample arrived, so the number describes this connection;
 *   - `rateFloor: true` — a sub-case of the above: the sample landed faster than the window could be
 *     opened, so the divisor was clamped up and `kbps` is a proven MINIMUM ("at least 33 Mbps"), never
 *     a measurement. On a LAN, a real value computed from a 0.9 ms window reads 9.5 Tbps and means less;
 *   - `rateReliable: false` — nothing about speed may be claimed. An HLS master playlist is 200 bytes
 *     and is over in a millisecond: that answered, it did not stream.
 *
 * Cost control, because this sits in a request path:
 *   - results are cached in data/probe-cache.json keyed by a hash of url + the headers we replay;
 *     ok answers are trusted for PROBE_OK_TTL_MS (4 min), failures are re-tried after PROBE_FAIL_TTL_MS
 *     (60 s) — a dead link coming back to life should not cost the household an evening;
 *   - concurrent lookups of the same URL are coalesced into one request;
 *   - a global cap (PROBE_CONCURRENCY, 4) means two people browsing at once never hammer one addon;
 *   - probeAll() waits at most PROBE_BUDGET_MS (1.5 s) for the batch. Anything that has not answered
 *     when the budget is spent is simply `null` in the result AND keeps running in the background, so
 *     the next view finds it warm. A page view never waits longer than that, whatever the internet does.
 *   - nothing here throws: a probe that cannot answer contributes nothing, and the source keeps the
 *     score the metadata ranking gave it. With PROBE_ENABLED=0 no measurement is taken and none of the
 *     probe fields or weights appear anywhere: those responses are exactly as they were before this
 *     module existed.
 *
 * No npm, no framework: http/https from Node, JSON file, atomic rename.
 * Server address and household identifiers are never written here (repo rule).
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
// The addons transport: the public-address wall (resolve before connect, pin the validated answer,
// per-hop redirect re-validation). A probe is a ranged GET with a measured latency — exactly the
// primitive that turns it into a reachability oracle for the hub's own loopback and LAN if it is
// allowed to open sockets anywhere, so a source URL the wall refuses is simply not probeable.
const transport = require('./addons').util;

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const FILE = process.env.PROBE_FILE || path.join(DATA_DIR, 'probe-cache.json');

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const OFF = ['0', 'false', 'off', 'no'];

const ENABLED = !OFF.includes(String(process.env.PROBE_ENABLED === undefined ? '1' : process.env.PROBE_ENABLED).toLowerCase());
// 256 KB is enough to time a stream: at even 1 Mbps that is two seconds of media, and a source that
// cannot push 256 KB through in a couple of seconds is a source the viewer is going to buffer on.
const PROBE_BYTES = Math.min(4 * 1024 * 1024, Math.max(8192, num(process.env.PROBE_BYTES, 256 * 1024)));
// A rate measured over 5 ms is not a rate. Keep reading until this much time has actually passed, so a
// fast CDN and a 0.5x-realtime one are told apart instead of both looking instantaneous.
const MIN_SAMPLE_MS = Math.min(2000, Math.max(50, num(process.env.PROBE_MIN_SAMPLE_MS, 250)));
// ... and never read more than this much, however fast the pipe is (4 x the sample size).
const SAMPLE_BYTES_MAX = PROBE_BYTES * Math.min(8, num(process.env.PROBE_SAMPLE_MULTIPLIER, 4));
// Slightly under PROBE_BUDGET_MS on purpose: a source that is merely SLOW must still be measured inside
// the request path, because "this one streams at 0.8 Mbps" is exactly the answer the viewer needs.
const PROBE_TIMEOUT_MS = num(process.env.PROBE_TIMEOUT_MS, 1200);
// Four minutes, not twelve: direct addon links are often signed and stop answering before an
// evening ends. A stale "working" row is how a player was handed a URL that now returns 404.
const OK_TTL_MS = num(process.env.PROBE_OK_TTL_MS, 4 * 60 * 1000);
const FAIL_TTL_MS = num(process.env.PROBE_FAIL_TTL_MS, 60 * 1000); // a dead link is a rumour for a minute
// Free Heroku dynos and their friends on Render/Koyeb/Railway are where scraper APIs sleep between
// viewers. The first request wakes the box and can take 2-6 s; every request after it is fast. A
// 1.2 s verdict calls that "dead", the play refuses the copy, and the viewer's second tap — which
// woke the box — works. That gap is the "works on retry" bug. Ask these hosts for their wake-up
// time once, up front.
const COLD_HOST = /herokuapp\.com|onrender\.com|koyeb\.app|railway\.app|fly\.dev|\bweb\.app\b|workers\.dev/i;
const COLD_START_WAIT_MS = num(process.env.PROBE_COLD_START_MS, 6000);
function coldAllowance(url, timeoutMs) {
  return COLD_HOST.test(String(url || '')) ? Math.max(timeoutMs, COLD_START_WAIT_MS) : timeoutMs;
}
function coldAwareTimeout(url, timeoutMs) {
  return COLD_HOST.test(String(url || '')) ? Math.max(timeoutMs, COLD_START_WAIT_MS) : timeoutMs;
}
const CONCURRENCY = Math.min(16, Math.max(1, num(process.env.PROBE_CONCURRENCY, 4)));
const BUDGET_MS = num(process.env.PROBE_BUDGET_MS, 1500); // a request never waits longer than this
const CACHE_MAX = num(process.env.PROBE_CACHE_MAX, 600); // entries kept; oldest are pruned on save
const MAX_REDIRECTS = 3;
const UA = process.env.ADDON_UA || 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 ScenixHub/0.1';

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---- persistence --------------------------------------------------------------------------------

/** { entries: { key: {url, ok, status, latencyMs, bytes, kbps, contentType, seekable, error, checkedAt} }, updatedAt } */
let state = load();
let saveTimer = null;

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const entries = raw && typeof raw.entries === 'object' ? raw.entries : {};
    return { entries, updatedAt: Number(raw && raw.updatedAt) || 0 };
  } catch (e) {
    if (e.code !== 'ENOENT') log('PROBE load failed', e.message);
    return { entries: {}, updatedAt: 0 };
  }
}

function save() {
  try {
    prune();
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
    fs.renameSync(tmp, FILE);
  } catch (e) {
    log('PROBE save failed', e.message); // losing it costs a re-probe, nothing else
  }
}

/** Keep the file small and honest: nothing older than a generous multiple of the TTL, newest CACHE_MAX. */
function prune() {
  const horizon = Math.max(OK_TTL_MS, FAIL_TTL_MS) * 20;
  const now = Date.now();
  let list = Object.entries(state.entries).filter(([, v]) => v && now - (Number(v.checkedAt) || 0) <= horizon);
  if (list.length > CACHE_MAX) {
    list.sort((a, b) => (Number(b[1].checkedAt) || 0) - (Number(a[1].checkedAt) || 0));
    list = list.slice(0, CACHE_MAX);
  }
  state.entries = Object.fromEntries(list);
}

/** Coalesce writes: a home screen touching 40 links must not mean 40 file writes. */
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    save();
  }, 1000);
  if (saveTimer.unref) saveTimer.unref();
}

// ---- the key ------------------------------------------------------------------------------------

/** Stable short hash, used for the cache key and for the source ids the app passes back as `exclude`. */
function hash(...parts) {
  return crypto.createHash('sha1').update(parts.map((p) => String(p == null ? '' : p)).join('\n')).digest('hex');
}

/** The headers change the answer (a Referer-gated CDN), so they are part of the key.
 *  The query is NOT: a file host mints a fresh signed link on every press against the same file, and
 *  keying on the token made every press re-probe what was measured seconds ago — measured 0.7-0.8 s of
 *  probe time on each warm press for a file already probed. Path plus headers identify the file; the
 *  token only identifies the visit. Stored entries keep their original url, so serving still redirects
 *  through the link that was actually measured. */
function keyFor(url, headers) {
  const base = String(url || '').split('?')[0].split('#')[0];
  const h = Object.entries(headers || {})
    .filter(([k]) => !/^host|connection|range|accept-encoding$/i.test(k))
    .map(([k, v]) => k.toLowerCase() + ':' + v)
    .sort()
    .join(';');
  return hash(base, h).slice(0, 16);
}

/**
 * Only a plain http(s) URL can be touched. A magnet is a promise about a swarm, not an endpoint.
 * Loopback, link-local and private addresses are refused outright (fail fast): probing them answers
 * "how fast does this host answer", which is exactly the latency oracle an addon-supplied URL must not
 * become. The one exception a caller may grant is `allowLoopback` — the play walk measures the hub's
 * own engine, which lives on loopback by design, and timing it is timing this hub's own serving, not
 * someone else's LAN. Hostnames are re-checked per hop inside the walk, where the transport resolves
 * them; `allowLoopback` still never admits a private LAN address.
 */
function probeable(url, opts = {}) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const loopback = host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host) || host === '0.0.0.0';
    if (loopback && opts.allowLoopback) return true;
    if (!host || loopback || host === 'localhost' || /\.(localhost|local|internal|home|lan)$/.test(host)) return false;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) return transport.isPublicAddress(host);
    return true; // a name: the transport's per-hop resolution decides before any socket opens
  } catch (e) {
    return false;
  }
}

/**
 * A stable id for one candidate source, so the app can name the exact link it wants left out
 * (`POST /app/v1/switch {exclude:["src…"]}`) instead of matching on a label two addons worded alike.
 * It hashes what identifies the source within one title - which addon produced it, what kind of thing
 * it is, its quality/size/label and its URL - so the same source keeps the same id across requests
 * while the addon cache holds it, and a different feed never collides with it.
 */
function sourceId(source) {
  if (!source || typeof source !== 'object') return null;
  if (source._streamKey && !source._url) return 'src' + hash(source._addon, source._streamKey).slice(0, 20);
  return 'src' + hash(
    source._addon, source.provider, source.kind, source.quality, source.sizeBytes, source.label, source._url
  ).slice(0, 10);
}

// ---- one probe ------------------------------------------------------------------------------------

function mediaFormat(head) {
  const start = head.toString('utf8').replace(/^\s+/, '');
  if (/^#EXTM3U(?:\s|$)/.test(start)) return 'hls';
  if (/^(?:<\?xml[^>]*\?>\s*)?<MPD[\s>]/i.test(start)) return 'dash';
  if (head.subarray(4, 8).toString('ascii') === 'ftyp') return 'mp4';
  if (head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
    return head.includes('webm') ? 'webm' : 'mkv';
  }
  if (head.subarray(0, 4).toString('ascii') === 'RIFF'
      && head.subarray(8, 12).toString('ascii') === 'AVI ') return 'avi';
  if (head[0] === 0x47 && head[188] === 0x47 && head[376] === 0x47) return 'ts';
  if (head.subarray(0, 3).toString('ascii') === 'FLV') return 'flv';
  return null;
}

/**
 * GET the first `maxBytes` of `url`, with a hard wall-clock cap. We always stop the transfer ourselves
 * (that is the point), so "aborted" is a normal outcome and never means failure: what matters is that
 * the server answered with 2xx and started moving real media bytes.
 * An HTML page answering 200 (a parked domain, a captcha, an addon's landing page) is NOT a stream —
 * that verdict is the whole reason this module exists.
 */
function probeOne(url, headers = {}, { timeoutMs = PROBE_TIMEOUT_MS, maxBytes = PROBE_BYTES, allowLoopback = false } = {}) {
  timeoutMs = coldAllowance(url, timeoutMs); // a sleeping dyno is waking, not dying
  // hrtime, not Date.now: a transfer over a fast pipe finishes in well under a millisecond, and a
  // clock that cannot see it reports a 0 ms window, which would report the speed as zero.
  const t0 = process.hrtime.bigint();
  const ms = (big) => Number(big) / 1e6; // nanoseconds -> milliseconds
  const rnd = (v) => Math.round(v * 10) / 10; // 0.1 ms resolution is plenty
  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    let status = null;
    let contentType = null;
    let fileName = null;
    let seekable = false;
    let bytes = 0;
    const sample = Buffer.alloc(512);
    let ttfb = null; // hrtime mark of the response headers
    let firstByte = null; // hrtime mark of the first body byte

    const result = (extra) => {
      const transferMs = firstByte ? ms(process.hrtime.bigint() - firstByte) : 0;
      // A rate needs a window worth dividing by. Two different things can make a number here:
      //   - the transfer ran long enough to time directly (transferMs >= MIN_SAMPLE_MS): a measurement;
      //   - the whole sample arrived before that window closed (bytes >= maxBytes in 0.9 ms on a LAN):
      //     then the rate is a LOWER BOUND — 1 MB inside 0.9 ms is also 1 MB inside 250 ms, so clamp the
      //     divisor up and report what can be proved rather than 9.5 Tbps of rounding error;
      //   - a few hundred bytes arrived and the response simply ended (an HLS master playlist): that is
      //     a completed request, not a stream, so no speed may be claimed from it at all.
      const timed = transferMs >= MIN_SAMPLE_MS;
      const fullSample = bytes >= maxBytes;
      const rateReliable = bytes > 0 && (timed || fullSample);
      const rateFloor = rateReliable && !timed; // true: the number below is a "at least", not a value
      const denom = rateFloor ? MIN_SAMPLE_MS : transferMs;
      const kbps = denom > 0 ? (bytes * 8) / denom : 0; // bytes*8 bits over denom/1000 s, /1000 = kbps
      return {
        ok: false,
        status,
        latencyMs: ttfb == null ? null : rnd(ms(ttfb - t0)),
        bytes,
        kbps: Math.round(kbps * 10) / 10,
        rateReliable,
        rateFloor,
        contentType,
        fileName,
        mediaFormat: mediaFormat(sample.subarray(0, Math.min(bytes, sample.length))),
        seekable,
        sampleMs: rnd(transferMs), // how long the rate was measured over — honesty about the number
        checkedAt: Date.now(),
        ...extra,
      };
    };
    const finish = (extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      if (req) { try { req.destroy(); } catch (e) { /* already gone */ } }
      resolve(result(extra || {}));
    };

    // Our own budget. If bytes already moved, the measurement we have IS the answer — the abort is ours,
    // not the server refusing. If nothing moved, it is a timeout.
    const hard = setTimeout(() => {
      if (bytes > 0) finish({ ok: status >= 200 && status < 300, error: null, partial: true });
      else if (ttfb != null) finish({ ok: false, error: 'headers, then silence: no bytes in ' + timeoutMs + 'ms' });
      else finish({ ok: false, error: 'no answer in ' + timeoutMs + 'ms' });
    }, timeoutMs);
    if (hard.unref) hard.unref();

    const walk = async (target, redirectsLeft) => {
      let mod;
      try {
        mod = new URL(target).protocol === 'https:' ? https : http;
      } catch (e) {
        return finish({ ok: false, error: 'bad url' });
      }
    // Same public-address wall as the check(): every hop resolved and pinned before a socket opens, so
    // the verdict cannot become a timing oracle for this hub's loopback or LAN. A host the caller has
    // explicitly vouched for as the hub's own engine (allowLoopback, set from the engine allowlist in
    // index.js) skips the wall — it is this hub's own serving being measured, and the wall's public-only
    // rule would make every gateway walk refuse to measure it.
    const loopbackOk = allowLoopback && (() => {
      try {
        const h = new URL(target).hostname.toLowerCase().replace(/^\[|\]$/g, '');
        return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h) || h === '0.0.0.0';
      } catch (e) { return false; }
    })();
    let addresses = null;
    if (!loopbackOk) {
      try {
        addresses = await transport.resolvePublicAddresses(target, timeoutMs);
      } catch (e) {
        return finish({ ok: false, error: 'not a public address' });
      }
    }
    req = mod.get(target, {
      headers: { 'User-Agent': UA, Accept: '*/*', 'Accept-Encoding': 'identity', Range: 'bytes=0-' + (maxBytes - 1), ...headers },
      timeout: timeoutMs,
      ...(loopbackOk ? {} : { lookup: transport.pinnedLookup(addresses) }),
    }, (res) => {
        status = res.statusCode;
        if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          return walk(new URL(res.headers.location, target).toString(), redirectsLeft - 1);
        }
        ttfb = process.hrtime.bigint(); // every answer is timed, including a 404: "dead in 90 ms" is useful
        if (status >= 400) {
          res.resume();
          return finish({ ok: false, error: 'HTTP ' + status });
        }
        if (status < 200) return finish({ ok: false, error: 'HTTP ' + status });

        contentType = String(res.headers['content-type'] || '').toLowerCase() || null;
        // The file's own name is the only cheap evidence about WHICH film answered. A provider can
        // return a perfect MP4 for the wrong title; the filename is worth carrying to the picker.
        const cd = String(res.headers['content-disposition'] || '');
        const star = /filename\*=UTF-8''([^;]+)/i.exec(cd);
        const plain = /filename="?([^";]+)"?/i.exec(cd);
        const rawName = star ? star[1] : (plain ? plain[1] : '');
        if (rawName) {
          try { fileName = decodeURIComponent(rawName).split(/[\\/]/).pop().slice(0, 180); }
          catch (e) { fileName = rawName.split(/[\\/]/).pop().slice(0, 180); }
        }
        seekable = status === 206 || /bytes/i.test(String(res.headers['accept-ranges'] || ''));
        res.on('data', (chunk) => {
          if (!firstByte) firstByte = process.hrtime.bigint();
          if (bytes < sample.length) chunk.copy(sample, bytes, 0, sample.length - bytes);
          bytes += chunk.length;
          const window = ms(process.hrtime.bigint() - firstByte);
          if (bytes >= SAMPLE_BYTES_MAX) {
            // A fast pipe: we have all the evidence we asked for.
            finish({ ok: true, error: null, sampleMax: true });
          } else if (bytes >= maxBytes && window >= MIN_SAMPLE_MS) {
            // Enough bytes AND enough time: the rate is a measurement, not a rounding error.
            finish({ ok: true, error: null });
          }
        });
        res.on('end', () => {
          // An HTML page with a 200 is a dead source wearing a costume.
          const head = sample.subarray(0, Math.min(bytes, sample.length));
          if (!mediaFormat(head) && looksLikeHtml(head.toString('utf8'), contentType, target)) {
            return finish({ ok: false, error: 'answered 200 with an HTML page, not a stream' });
          }
          finish({ ok: bytes > 0, error: bytes > 0 ? null : '200 with no bytes' });
        });
        res.on('error', () => finish({ ok: bytes > 0, error: bytes > 0 ? null : 'stream read failed' }));
      });
      req.on('timeout', () => {
        if (bytes > 0) return finish({ ok: true, error: null, partial: true });
        finish({ ok: false, error: 'timeout ' + timeoutMs + 'ms' });
      });
      req.on('error', (e) => {
        if (bytes > 0) return finish({ ok: true, error: null, partial: true });
        finish({ ok: false, error: e.code || e.message || 'connect failed' });
      });
    };

    walk(url, MAX_REDIRECTS);
  });
}

/**
 * Is this link a stream, or a page wearing a stream's URL?
 *
 * A direct/adaptive addon can mint its playable URL at play time, so the hub has never measured that
 * exact URL: the probe cache has nothing to say about it, and an HTML service page answering 200 reaches
 * the player and is reported there as a corrupt file. This is the cheapest question that separates the
 * two — one ranged GET of a few KB, a hard cap of about a second, and no cache write. A real media body
 * starts with bytes that are not a document, and an HLS/DASH manifest is recognised by its own first
 * line. A non-2xx answer, an HTML document, or a 2xx with nothing in it is refused.
 *
 * The verdict is deliberately lenient about speed: a link that has already started sending bytes when
 * the cap is spent is accepted, and a slow-but-real stream is never failed here. This check exists to
 * catch the wrong KIND of answer; the picker's measured ordering already knows how to avoid slow ones.
 *
 * Returns { ok, reason, status, contentType, bytes, latencyMs, checkedAt } and never throws.
 */
function check(url, headers = {}, { timeoutMs = 1200, maxBytes = 4096, allowLoopback = false } = {}) {
  timeoutMs = coldAllowance(url, timeoutMs); // a sleeping dyno is waking, not dying
  const verdict = (ok, reason, extra) => ({
    ok,
    reason: reason || null,
    status: null,
    contentType: null,
    bytes: 0,
    latencyMs: null,
    checkedAt: Date.now(),
    ...(extra || {}),
  });
  if (!probeable(url, { allowLoopback })) return Promise.resolve(verdict(false, 'not an HTTP URL'));

  const t0 = process.hrtime.bigint();
  const ms = (big) => Number(big) / 1e6;
  const rnd = (v) => Math.round(v * 10) / 10;
  // Enough to sniff a document and no more: one chunk of a real stream is usually this size already.
  const bytesLimit = Math.min(64 * 1024, Math.max(512, maxBytes));
  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    let status = null;
    let contentType = null;
    let bytes = 0;
    let head = '';
    let ttfb = null;

    const done = (ok, reason, extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      if (req) { try { req.destroy(); } catch (e) { /* already gone */ } }
      resolve(verdict(ok, reason, {
        status,
        contentType,
        bytes,
        latencyMs: ttfb == null ? null : rnd(ms(ttfb - t0)),
        ...(extra || {}),
      }));
    };
    // A document is not a stream even when the content-type lies. `#EXTM3U`, an XML declaration and an
    // MPD root are the only manifests this hub can hand a player, so they are the only non-media openers
    // allowed. The content-type is deliberately not used here: CDNs label real HLS `text/html` often
    // enough that the bytes are the better witness, and a media body never starts with markup or JSON.
    const judge = (extra) => {
      const manifest = /^\s*(?:#EXTM3U|<\?xml|<MPD[\s>])/i.test(head);
      if (!manifest && /^\s*[<{\[]/.test(head)) {
        return done(false, 'answered with a document, not a stream', extra);
      }
      if (bytes <= 0) return done(false, 'answered ' + (status == null ? 'nothing' : status) + ' with no bytes', extra);
      return done(true, null, extra);
    };

    const hard = setTimeout(() => {
      // Bytes already moving: a slow start is not a reason to refuse a real stream. A document that has
      // only half arrived is still a document, and refusing it is the whole point of this check.
      if (bytes > 0) return judge({ partial: true });
      done(false, ttfb != null ? 'headers, then no bytes in ' + timeoutMs + 'ms' : 'no answer in ' + timeoutMs + 'ms');
    }, timeoutMs);
    if (hard.unref) hard.unref();

    const walk = async (target, redirectsLeft) => {
      let mod;
      try {
        mod = new URL(target).protocol === 'https:' ? https : http;
      } catch (e) {
        return done(false, 'bad url');
      }
      // Same public-address wall as probeOne. A loopback host the caller vouched for (the hub's own
      // engine) skips the wall for the same reason probeOne skips it.
      const loopbackOk = allowLoopback && (() => {
        try {
          const h = new URL(target).hostname.toLowerCase().replace(/^\[|\]$/g, '');
          return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h) || h === '0.0.0.0';
        } catch (e) { return false; }
      })();
      let addresses = null;
      if (!loopbackOk) {
        try {
          addresses = await transport.resolvePublicAddresses(target, timeoutMs);
        } catch (e) {
          return done(false, 'not a public address');
        }
      }
      req = mod.get(target, {
        headers: { 'User-Agent': UA, Accept: '*/*', 'Accept-Encoding': 'identity', Range: 'bytes=0-' + (bytesLimit - 1), ...headers },
        timeout: timeoutMs,
        ...(loopbackOk ? {} : { lookup: transport.pinnedLookup(addresses) }),
      }, (res) => {
        status = res.statusCode;
        if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          return walk(new URL(res.headers.location, target).toString(), redirectsLeft - 1);
        }
        ttfb = process.hrtime.bigint();
        if (status < 200 || status >= 300) {
          res.resume();
          return done(false, 'HTTP ' + status);
        }
        contentType = String(res.headers['content-type'] || '').toLowerCase() || null;
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (head.length < 1024) head += chunk.slice(0, 1024 - head.length).toString('utf8');
          // Enough to know what kind of answer this is: stop instead of downloading the sample.
          if (head.length >= 512 || bytes >= bytesLimit) judge();
        });
        res.on('end', () => judge());
        res.on('error', () => {
          if (bytes > 0) judge();
          else done(false, 'stream read failed');
        });
      });
      req.on('timeout', () => {
        if (bytes > 0) judge({ partial: true });
        else done(false, 'timeout ' + timeoutMs + 'ms');
      });
      req.on('error', (e) => {
        if (bytes > 0) judge({ partial: true });
        else done(false, e.code || e.message || 'connect failed');
      });
    };

    walk(url, MAX_REDIRECTS);
  });
}

/**
 * A real media file or a real manifest says what it is in its first bytes; a parked domain, a captcha
 * or an addon's landing page answers 200 with a document. Content-type alone is not evidence in either
 * direction — plenty of CDN-hosted HLS says `text/html` — so the sniff decides.
 */
function looksLikeHtml(head, contentType, url) {
  const s = String(head || '').replace(/^\s+/, '');
  if (/^#EXTM3U/.test(s) || /^<MPD[\s>]/i.test(s) || /^<\?xml/i.test(s)) return false; // a real manifest
  if (/^<!doctype html|^<html/i.test(s)) return true;
  if (contentType && /text\/html/i.test(contentType) && !/\.m3u8|\.mpd(\?|#|$)/i.test(String(url || ''))) return true;
  return false;
}

// ---- cache + coalescing + concurrency --------------------------------------------------------------

const inflight = new Map(); // key -> promise
let active = 0;
const waiters = [];
const stats = {
  // "measured" = probes this process actually ran; "cache" = answers reused from data/probe-cache.json.
  probes: 0, measuredOk: 0, measuredFail: 0, cacheHits: 0, coalesced: 0,
  budgetMisses: 0, late: 0, capped: 0, // a batch that ran out of time / finished after it / queued for a slot
};

/** Global semaphore: no matter how many requests are in flight, at most CONCURRENCY probes run. */
function acquire() {
  if (active < CONCURRENCY) {
    active++;
    return Promise.resolve();
  }
  stats.capped++;
  return new Promise((resolve) => waiters.push(resolve));
}

function release() {
  const next = waiters.shift();
  if (next) next(); // the slot moves with it
  else active--;
}

function age(entry) {
  return Date.now() - (Number(entry && entry.checkedAt) || 0);
}

function freshEnough(entry) {
  if (!entry) return false;
  const ttl = entry.ok === true ? OK_TTL_MS : FAIL_TTL_MS;
  return age(entry) <= ttl;
}

function publicEntry(entry) {
  if (!entry) return null;
  return {
    ok: entry.ok === true,
    status: Number.isFinite(entry.status) ? entry.status : null,
    latencyMs: Number.isFinite(entry.latencyMs) ? entry.latencyMs : null,
    bytes: Number.isFinite(entry.bytes) ? entry.bytes : 0,
    kbps: Number.isFinite(entry.kbps) ? entry.kbps : 0,
    // false for a measurement too short to be a speed (a 200-byte playlist) and for anything written
    // by an older hub, which did not know to say. Ranking only claims buffering when this is true.
    rateReliable: entry.rateReliable === true,
    // true when kbps is a proven minimum rather than a value ("at least this fast"): the sample landed
    // faster than the timing window, so the divisor was clamped up instead of reporting rounding error.
    rateFloor: entry.rateFloor === true,
    contentType: entry.contentType || null,
    fileName: entry.fileName || null,
    mediaFormat: entry.mediaFormat,
    seekable: entry.seekable === true,
    error: entry.error || null,
    checkedAt: Number(entry.checkedAt) || null,
    ageMs: age(entry),
    sampleMs: Number.isFinite(entry.sampleMs) ? entry.sampleMs : null,
  };
}

/**
 * Measure one URL, or reuse a fresh measurement. Never rejects: a probe that cannot answer is `null`.
 * `force` ignores the cache (the app asked for a re-check because playback was stalling).
 */
function probeUrl(url, headers = {}, { force = false, timeoutMs = PROBE_TIMEOUT_MS, allowLoopback = false } = {}) {
  if (!ENABLED || !probeable(url, { allowLoopback })) return Promise.resolve(null);
  const key = keyFor(url, headers);
  const hit = state.entries[key];
  if (!force && freshEnough(hit)) {
    stats.cacheHits++;
    return Promise.resolve(publicEntry(hit));
  }
  if (inflight.has(key)) {
    stats.coalesced++;
    return inflight.get(key);
  }
  const p = acquire()
    .then(() => probeOne(url, headers, { timeoutMs, allowLoopback })
      .finally(release)
      .catch((e) => {
        log('PROBE INTERNAL FAIL', e.message); // a probe must never throw into a request path
        return { ok: false, error: 'probe error: ' + e.message, checkedAt: Date.now(), bytes: 0 };
      }))
    .then((r) => {
      inflight.delete(key);
      state.entries[key] = { url, ...r };
      state.updatedAt = Date.now();
      stats.probes++;
      if (r.ok) stats.measuredOk++;
      else stats.measuredFail++;
      scheduleSave();
      return publicEntry(state.entries[key]);
    })
    .catch((e) => {
      inflight.delete(key);
      log('PROBE FAIL', e.message);
      return null;
    });
  inflight.set(key, p);
  return p;
}

const sleep = (ms) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  if (t.unref) t.unref();
});

/**
 * Probe a batch within one wall-clock budget. Returns an array the same length as `targets`, with
 * `null` wherever the probe could not answer in time — the caller then behaves exactly as it did
 * before probing existed.
 * Anything still running when the budget is spent is NOT cancelled: it finishes in the background and
 * lands in the cache, so the next view of this title is warm.
 */
async function probeAll(targets, { budgetMs = BUDGET_MS, force = false, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const list = Array.isArray(targets) ? targets : [];
  const out = new Array(list.length).fill(null);
  if (!ENABLED || !list.length) return out;

  let pending = 0;
  let expired = false; // set once the budget is spent: anything answering after that is for the NEXT view
  const running = [];
  list.forEach((t, i) => {
    const url = t && (t.url || t);
    if (!probeable(url)) return;
    pending++;
    const headers = (t && t.headers) || {};
    const p = probeUrl(url, headers, { force, timeoutMs })
      .then((r) => {
        out[i] = r;
        if (expired) stats.late++;
        return r;
      })
      .catch(() => null);
    running.push(p);
  });
  if (!pending) return out;

  const left = Math.max(0, Math.round(budgetMs));
  const raced = await Promise.race([Promise.all(running), sleep(left).then(() => 'budget')]);
  if (raced === 'budget') {
    expired = true;
    stats.budgetMisses++;
  }
  return out;
}

/** Synchronous read of what we already measured — for a rule or a row that must not wait at all. */
function peek(url, headers = {}) {
  if (!ENABLED || !probeable(url)) return null;
  const e = state.entries[keyFor(url, headers)] || null;
  // Freshness or nothing: entries are only swept after ~80 min, and `mintedRefusal` reads OK verdicts
  // through here — an hour-old "this signed link was alive" hands an expired link straight to the TV
  // while the same function age-checks failures. An expired OK is not a fact; it is a guess.
  return e && freshEnough(e) ? publicEntry(e) : null;
}

/** Drop a measurement (the app reported "this one buffered": do not trust it until it is re-measured). */
/**
 * Drop every link verdict on record, in memory and on disk. A greyed-out source and a source that was
 * never tried must not look alike forever because one bad evening was remembered.
 */
function clearCache() {
  const n = Object.keys(state.entries).length;
  state = { entries: {}, updatedAt: 0 };
  inflight.clear();
  save();
  return n;
}

function invalidate(url, headers = {}) {
  if (!probeable(url)) return false;
  const key = keyFor(url, headers);
  const had = Boolean(state.entries[key]);
  delete state.entries[key];
  if (had) scheduleSave();
  return had;
}

function status() {
  let ok = 0;
  let failed = 0;
  let fresh = 0;
  for (const entry of Object.values(state.entries)) {
    if (entry.ok === true) ok++;
    else failed++;
    if (freshEnough(entry)) fresh++;
  }
  return {
    file: FILE,
    enabled: ENABLED,
    entries: Object.keys(state.entries).length,
    fresh,
    working: ok,
    failed,
    ...stats,
    inFlight: inflight.size,
    running: active,
    queued: waiters.length,
    updatedAt: state.updatedAt || null,
    limits: {
      PROBE_BYTES, SAMPLE_BYTES_MAX, MIN_SAMPLE_MS, PROBE_TIMEOUT_MS, OK_TTL_MS, FAIL_TTL_MS,
      CONCURRENCY, BUDGET_MS, CACHE_MAX,
    },
  };
}

module.exports = {
  probeAll, probeUrl, probeOne, check, peek, invalidate, clearCache, keyFor, hash, probeable, sourceId, status,
  ENABLED, FILE,
  limits: { PROBE_BYTES, SAMPLE_BYTES_MAX, MIN_SAMPLE_MS, PROBE_TIMEOUT_MS, OK_TTL_MS, FAIL_TTL_MS, CONCURRENCY, BUDGET_MS, CACHE_MAX },
};
