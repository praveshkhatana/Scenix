'use strict';
/*
 * core/gateway.js — the seam where a torrent becomes a seekable HTTP stream.
 *
 * Why this exists: a magnet needs a torrent engine, and a 2 GB 32-bit TV is a poor place to run one.
 * The machine that hosts the hub (x86, plenty of RAM, wired) is a good place. A gateway downloads
 * torrent pieces in playback order and serves them back as an ordinary HTTP byte stream with Range
 * support, so the TV, a web page and a phone all play the same file with no torrent code on the
 * client at all — which is also the only way a browser tab can play what an addon hands us.
 *
 * The engine is a separate process, spoken to over HTTP. It is deliberately NOT linked in: the
 * engines worth using are GPL, and this hub stays MIT and dependency-free. Point the hub at one with
 *
 *   GATEWAY=http                    ask the hub to serve torrents itself
 *   TORR_URL=http://127.0.0.1:8090  where that engine listens
 *
 * On the hub host that is localhost, and the TV never learns the engine exists: it gets a plain
 * http URL with mode "gateway" and seeks it like any other file.
 *
 * Measured on the household hub (TorrServer MatriX.147.1, a 31 GB 2160p torrent, 14 seeders):
 *   sequential start  2 MB in 0.5 s = 33.6 Mbps  — above any bitrate ladder we run
 *   cold seek 2 GB in 2 MB in 21 s  = 0.79 Mbps  — a far jump still pays the peer round trip
 * That asymmetry is why "Auto" may pick a torrent to start a film but must keep measuring before it
 * promises a seek. See rules/source_ranking.js.
 */

const http = require('http');
const https = require('https');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { URL } = require('url');
// One-way dependency: the engine knows which file a torrent is, and only that makes it worth asking the
// file what languages it carries. core/media.js never asks about the engine.
const media = require('./media');
const readahead = require('./readahead');

/*
 * `GATEWAY` chooses where the swarm lives, not whether torrents exist:
 *   off   - no P2P here; torrent copies are handed to the client as links (the old default)
 *   http  - an external engine must already be answering at TORR_URL (the TorrServer habit)
 *   auto  - ask TORR_URL first; if nothing there answers *as this API*, run this hub's own engine
 *           (`hub/engines/builtin/server.js`) as a supervised child process on loopback
 * The default is auto because a household that installs the hub must get playable torrents without
 * installing a second program, and an operator who already runs an engine keeps theirs: the probe runs
 * before anything is spawned. Probing for the *API* rather than for an open port matters more than it
 * sounds — the current TorrServer release moved its routes (`/torrents` → `/api/torrents`), so a live
 * port can still be an engine that will never answer a file list, and the built-in engine is what saves
 * that installation instead of inheriting it.
 */
const GATEWAY_MODES = ['off', 'http', 'auto']; // the only values GATEWAY accepts (checked at startup)
const REQUESTED_MODE = String(process.env.GATEWAY || 'auto').trim().toLowerCase();
// Every caller downstream speaks in terms of "may I use an engine", so `auto` resolves into `http` here and
// the distinction survives only as ENGINE_KIND, which is what /healthz shows an operator.
const MODE = (REQUESTED_MODE === 'http' || REQUESTED_MODE === 'auto') ? 'http' : REQUESTED_MODE;
const ENGINE_MODE = MODE === 'http';
const EXTERNAL_ENGINE = String(process.env.TORR_URL || 'http://127.0.0.1:8090').replace(/\/+$/, '');
let ENGINE = EXTERNAL_ENGINE;
// Pick the client from the engine's own scheme. An https TORR_URL through http.get does not fail
// politely — it throws ERR_INVALID_PROTOCOL and, with no supervisor, takes the hub down. readahead.js
// already learned this lesson the hard way (prod outage, 2026-11-01); the engine URL is configurable,
// so this file must not assume the habit of a plain http localhost default.
let ELIB = /^https:/i.test(ENGINE) ? https : http;
/** Whose engine is live: the operator's, ours, or nobody's. */
let ENGINE_KIND = ENGINE_MODE ? 'external' : null;
/** Same format as the hub's own lines, so `grep 'PROXY TTFB' hub.log` reads across both files. */
const log = (...a) => console.log(new Date().toISOString(), ...a);

// A mistyped GATEWAY used to fall through and behave like "off" without saying so, quietly disabling
// every torrent path. Name the offending value and the accepted set at startup instead of degrading.
if (!GATEWAY_MODES.includes(REQUESTED_MODE)) {
  log('GATEWAY BAD VALUE', 'GATEWAY="' + REQUESTED_MODE + '"', 'accepted=' + GATEWAY_MODES.join(', '));
}
// Only needed when the engine is reached through something other than its own address.
const PUBLIC_ENGINE = process.env.TORR_PUBLIC_URL ? String(process.env.TORR_PUBLIC_URL).replace(/\/+$/, '') : '';

// The built-in engine runs as a separate process on purpose: its buffers stay out of the hub's heap, it can
// be restarted without dropping a viewer's session, and it keeps the seam identical to an external engine —
// the same four routes, the same tests, the same failure modes. A machine that cannot run it behaves exactly
// like `GATEWAY=off` did: an honest refusal instead of a magnet pretending to be a stream.
const BUILTIN_ENTRY = process.env.BUILTIN_ENGINE || path.join(__dirname, '..', 'engines', 'builtin', 'server.js');
const BUILTIN_CACHE = process.env.BUILTIN_CACHE_DIR ||
  path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'engine-cache');
const SPAWN_WAIT_MS = Number(process.env.GATEWAY_SPAWN_MS || 6000);
const SPAWN_TRIES = Number(process.env.GATEWAY_SPAWN_TRIES || 3);

// Metadata resolution is a round trip through the swarm; measured at ~3 s for a torrent this engine
// has seen before and longer for one it has not. The Play button can afford seconds — a film that
// starts 5 s late beats one that buffers every 20 s — but it must not be unbounded.
const PREPARE_BUDGET_MS = Number(process.env.GATEWAY_BUDGET_MS || 6000);
// A title page has all the time in the world; the Play button has none, so warming runs long. This is
// the engine's own clock for a metadata conversation, not the press's: the Play button waits its own tight
// budget and joins whatever this conversation has learned by then. 30 s gives a cold swarm - one this
// box's routing table has never met - two BEP 9 windows to answer while the synopsis is still on screen.
const WARM_BUDGET_MS = Number(process.env.GATEWAY_WARM_MS || 30000);
// How long to wait for the engine's answer to `add` itself. Different from the metadata wait above:
// on this engine a cold magnet takes 10-20 s just to answer the add, and the engine keeps working on
// it whether or not anyone is still holding the socket. Giving up at three seconds — which is what
// this used to be — made the hub abandon work it had started itself and call the copy unready.
const ADD_WAIT_MS = Number(process.env.GATEWAY_ADD_MS || 12000);
// How long one poll of the engine's file list may take. Idle, this engine answers `/torrents` in a
// millisecond; while it is streaming a file for a viewer it takes seconds — and the file it is
// streaming is usually the very one this press is waiting to be told about.
const GET_POLL_MS = Number(process.env.GATEWAY_GET_MS || 4000);
const PROBE_TIMEOUT_MS = 1500;

// How long a torrent we could not prepare stays blacklisted. "Not yet" and "never" are different facts
// and must not share one timeout: a copy whose metadata is still arriving is not blacklisted at all
// (prepareTorrent returns it as warming), while a torrent the engine read from end to end and found no
// video inside is not going to change its mind tonight.
const MISS_ENGINE_MS = Number(process.env.GATEWAY_MISS_ENGINE_MS || 45e3);
const MISS_DEAD_MS = Number(process.env.GATEWAY_MISS_DEAD_MS || 10 * 60e3);
// How long an engine reachability answer is trusted before it is asked again. The same value drives
// the background refresh, so a hub that starts with the engine already running answers its first Play
// press correctly instead of spending half a minute calling the engine "not checked".
const CHECK_TTL_MS = 30e3;

/** infoHash -> { fileId, fileName, fileSize, seeders, at } — what the engine told us about it. */
const prepared = new Map();
/* When the engine last answered "I cannot get info for this torrent yet" - the tracker and DHT drought
   signature in its log - remembered per hash: re-adding inside a minute of that answer only makes the
   engine pay for the same silence a second time, and at night the presses stack up into an add storm. */
const infoTimedOutAt = new Map();
const ADD_HOLD_MS = Number(process.env.GATEWAY_ADD_HOLD_MS || 60000);
/* Corpses of earlier hubs. A built-in engine that outlives its hub keeps listening on an ephemeral port
   nobody reads and holds cache pages in RAM; three were found stacked from December restarts while the
   live engine served through TorrServer. A process whose command line is our engine and whose start
   predates this hub's own cannot be ours: reap it, loudly. Deferred a tick so every declaration above
   is settled by the time it runs. */
process.nextTick(() => {
  let selfStart = 0;
  try { selfStart = fs.statSync('/proc/self').mtimeMs; } catch (e) { return; }
  let pids = [];
  try { pids = fs.readdirSync('/proc'); } catch (e) { return; }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    let cmd = '';
    try { cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').replace(/\0/g, ' '); } catch (e) { continue; }
    if (cmd.indexOf(BUILTIN_ENTRY) < 0) continue;
    let started = 0;
    try { started = fs.statSync('/proc/' + pid).mtimeMs; } catch (e) { continue; }
    if (started > selfStart - 2000) continue;   // younger than this hub: somebody else's child, keep it
    try {
      process.kill(Number(pid), 'SIGTERM');
      log('GATEWAY REAP STALE ENGINE', 'pid=' + pid, 'predates this hub by ' + Math.round((selfStart - started) / 1000) + 's');
    } catch (e) { /* died between the listing and the signal */ }
  }
});
// How many times this process has moved to a different engine. A measurement made against one engine is not
// an answer about the next one: the new engine may not even hold the torrent, and its swarm ramps from zero.
// Anything that remembers throughput per copy keys its entry to this number so a switch invalidates it.
let engineEpoch = 0;
// When a copy last became known to the current engine. A rate measured before that moment was taken through
// a cold path and must not outlive the preparation it led to.
const preparedAtOf = (hash) => {
  const h = String(hash || '').toLowerCase();
  if (!h) return 0;
  let best = 0;
  for (const [k, v] of prepared) if (k === h || k.startsWith(h + ':')) best = Math.max(best, Number(v && v.at) || 0);
  return best;
};
// Drop what this process believes about one copy: its file list (every season/episode variant) and any
// failure verdict. Nothing in the play path calls this today -- the shipped invalidations are the engine
// epoch above and the six-hour file-list TTL -- but a caller that needs the ordering case where a
// preparation happens *after* a throughput measurement has already been taken (the offline suite, an
// operator asking "what would this look like fresh") has to be able to ask for it without restarting the
// engine, because a restart moves `engineGeneration()` and then the memo expires by the epoch rule instead
// of the ordering rule. Returns how many entries were dropped, so a caller can assert it did something.
const forgetCopy = (hash) => {
  const h = String(hash || '').toLowerCase();
  if (!h) return 0;
  let n = 0;
  for (const k of [...prepared.keys()]) {
    if (k === h || k.startsWith(h + ':') || k === 'miss:' + h || k.startsWith('miss:' + h + ':')) {
      prepared.delete(k); n++;
    }
  }
  if (n) log('GATEWAY FORGET', 'hash=' + h.slice(0, 12), 'entries=' + n,
    'note=next press re-converses with the engine about this copy');
  return n;
};
/** Engine reachability, refreshed on a delay rather than per request. */
let engineSeen = { ok: false, at: 0, note: 'not checked' };

const VIDEO_EXT = /\.(mkv|mp4|avi|ts|m2ts|mov|webm|mpg|mpeg)$/i;

/** Pull the 40-char info hash out of a magnet, a bare infoHash, or a hash-bearing URL. */
/**
 * The info hash of a torrent source, wherever the addon chose to put it. Addons are inconsistent on
 * purpose: some hand over a magnet in `url`, some in `link`, and some (Torrentio, after our own
 * ranking pass) leave both null and carry only `infoHash`. Every one of those names the same torrent.
 */
function hashOf(source) {
  if (!source) return null;
  const raw = String(source.url || source.link || source.magnet || '');
  const m = raw.match(/btih:([a-fA-F0-9]{40})/i);
  if (m) return m[1].toLowerCase();
  // The addon already parsed the magnet for us; a bare 40-hex is the hash itself.
  const direct = String(source.infoHash || source.hash || '');
  if (/^[a-fA-F0-9]{40}$/.test(direct)) return direct.toLowerCase();
  const h = raw.match(/\b([a-fA-F0-9]{40})\b/);
  return h ? h[1].toLowerCase() : null;
}

/*
 * Two dialects of the same engine family, and a buyer's engine picks one of them for us.
 *
 * MatriX-era TorrServer took every instruction as an action on `POST /torrents` and streamed at
 * `/play/<hash>/<fileId>`. The current release put the API under `/api/`, speaks it as REST
 * (`POST /api/torrents {"link":…}`, `GET /api/torrents/<hash>`, `DELETE /api/torrents/<hash>`) and streams
 * at `/api/stream/<hash>/<fileId>`. Measured against the current release rather than assumed: its
 * `/torrents` answers 404 while `/api/torrents` answers a list; `/play/<hash>/0` answers 404 while
 * `/api/stream/<unknown-hash>/0` answers 500 from the handler that is trying to resolve it; and the file
 * list it returns kept the old field names (`file_stats[].id/path/length`), which is why adapting the
 * routes is enough and nothing downstream has to change. A hub that speaks only the old dialect calls a
 * perfectly healthy modern engine "no engine here" — that single mismatch is worth more playback than most
 * buffering work, because it fails every torrent on the shelf, not a slow one.
 *
 * The dialect is chosen by what the address actually answers. Never by a version banner: this engine's
 * `/version` route does not exist, and its UI reports a name in a `<title>` tag.
 */
let DIALECT = 'matrix';
const engineStreamPath = (hash, fileId) =>
  (DIALECT === 'modern' ? '/api/stream/' : '/play/') + hash + '/' + fileId;
async function engineAdd(link, timeoutMs) {
  const r = DIALECT === 'modern'
    ? await enginePost('/api/torrents', { link }, timeoutMs)
    : await enginePost('/torrents', { action: 'add', link, save_to_db: true }, timeoutMs);
  // The engine now carries a torrent the cached list never saw. Dropping the list here means the next
  // resident() or engineHolds() question pays one fresh trip instead of ranking against yesterday's
  // memory - which is how a just-added copy stayed invisible to the warm loop for the whole cache
  // window. A failed add leaves the cache alone.
  if (r && r.json) { listCache.at = 0; listCache.entry = null; }
  return r;
}
function engineStatus(hash, timeoutMs) {
  return DIALECT === 'modern'
    ? engineGet('/api/torrents/' + encodeURIComponent(hash), timeoutMs)
    : enginePost('/torrents', { action: 'get', hash }, timeoutMs);
}

/*
 * The engine's own list, answered from memory.
 *
 * Two callers ask what the engine holds right now: the ranking wants the residents it already carries
 * ranked above strangers, and a press must not re-add a magnet the engine is already feeding. Measured
 * on the household hub: a fresh engine answers the list in 0.18 s with 936 entries, and under the weight
 * of re-pressed titles the same question hangs past 8 s — which is how a healthy engine got pronounced
 * dead between two probes. So the list is asked at most once per LIST_CACHE_MS and every other question
 * inside that window is answered from that one answer, whoever asked first paying the trip.
 * GATEWAY_LIST_CACHE_MS tunes it; 45 s outlives any walk and dies before any engine outage matters.
 */
const LIST_CACHE_MS = Number(process.env.GATEWAY_LIST_CACHE_MS || 45e3);
const listCache = { at: 0, entry: null, inFlight: null };

/**
 * The engine's list as a plain array of entries, or null when the engine did not answer in time.
 * Concurrent callers share one in-flight question. A failed trip leaves the previous answer in place,
 * aged, so the next caller tries again instead of being fed a stale certainty forever.
 */
async function engineEntries(timeoutMs) {
  if (!ENGINE) return null;
  const now = Date.now();
  if (listCache.entry && now - listCache.at < LIST_CACHE_MS) return listCache.entry;
  if (!listCache.inFlight) {
    const to = timeoutMs || PROBE_TIMEOUT_MS * 2;
    const run = (async () => {
      // MatriX answers the question on POST /torrents; the current release moved it to GET /api/torrents.
      const r = DIALECT === 'modern'
        ? await engineGet('/api/torrents', to)
        : await enginePost('/torrents', { action: 'list' }, to);
      if (!r || !r.json) return null;
      const arr = Array.isArray(r.json.torrents) ? r.json.torrents
        : (Array.isArray(r.json) ? r.json : []);
      listCache.at = Date.now();
      listCache.entry = arr;
      return arr;
    })();
    listCache.inFlight = run;
    try {
      return await run;
    } finally {
      if (listCache.inFlight === run) listCache.inFlight = null;
    }
  }
  return listCache.inFlight;
}

/**
 * Whether the engine's list says it already carries this torrent. False when the list did not answer:
 * unknown never reads as "yes", because skipping an add on a guess is how a torrent that was never
 * added ends up never played.
 */
async function engineHolds(hash) {
  const arr = await engineEntries();
  if (!arr) return false;
  return arr.some((t) => String(t.hash || t.infoHash || '').toLowerCase() === String(hash).toLowerCase());
}

/**
 * What this engine already holds, in one shape regardless of dialect.
 *
 * The add-on ranking cannot see it: a torrent sitting warm in the engine, with peers and metadata, is an
 * instant play, while six fresh candidates from the shelf all start from zero. Stremio never asks its
 * engine this question. Measured here: the hub queued nine dead copies of a title (peers=0, metadata never
 * arriving) while the very same TorrServer held another release of it at 409 peers, because nothing in the
 * play path consulted the engine about what it already knew. Exposed as `resident()` for the walk to rank
 * against; the hub decides, this only reports. The question itself is answered from the short-lived memory
 * in engineEntries: a ranking that runs per press and a press that re-runs per retry would otherwise spend
 * a fresh list trip each, and the list is the slowest question an engine under load has.
 */
async function resident(timeoutMs, episode) {
  if (!ENGINE) return [];
  const arr = (await engineEntries(timeoutMs)) || [];
  return arr.map((t) => {
    const files = filesOf(t);
    const exactFile = episode ? pickFile(files, episode, true) : null;
    return {
      hash: String(t.hash || t.infoHash || '').toLowerCase(),
      name: String(t.name || ''),
      size: Number(t.torrent_size) || 0,
      peers: Number(t.total_peers) || 0,
      files: files.length,
      status: String(t.stat_string || ''),
      hasEpisode: !!exactFile,
      episodeHeadBytes: Number(exactFile?.scenix_head_bytes) || 0,
    };
  }).filter((t) => /^[0-9a-f]{40}$/.test(t.hash));
}

/** One GET against the engine. Never throws: a dead engine is a fact, not an exception. */
function engineGet(pathAndQuery, timeoutMs) {
  return new Promise((resolve) => {
    let url;
    try { url = new URL(ENGINE + pathAndQuery); } catch (e) { return resolve({ error: 'bad TORR_URL: ' + e.message }); }
    const req = ELIB.get(url, { timeout: timeoutMs || PROBE_TIMEOUT_MS }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 400) return resolve({ error: 'engine HTTP ' + res.statusCode, body: body.slice(0, 200) });
        try { resolve({ json: JSON.parse(body) }); } catch (e) { resolve({ text: body.slice(0, 400) }); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ error: 'engine timeout' }); });
    req.on('error', (e) => resolve({ error: 'engine unreachable: ' + (e.code || e.message) }));
  });
}

/**
 * The engine reports a torrent's files in two places with two field names: `file_stats[].size` while
 * the torrent is loaded, and `data.TorrServer.Files[].length` in the stored record, which is the only
 * one present once the engine has idled the torrent out. Read both, so a warm hash answers instantly
 * and a cold one still answers.
 */
function filesOf(record) {
  if (!record) return [];
  const live = Array.isArray(record.file_stats) ? record.file_stats : [];
  if (live.length) return live;
  let data = record.data;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { data = null; } }
  const stored = (data && data.TorrServer && data.TorrServer.Files) || [];
  return Array.isArray(stored) ? stored : [];
}

/** Biggest video file, else biggest file — in a folder torrent the largest entry is the film.
 *
 * `want` is the episode the viewer asked for. Half the torrents for a series are season packs: one
 * torrent, eight or twenty-four files inside it. Picking the biggest from a pack used to mean pressing
 * Play on S01E04 and watching S01E01, because the longest episode is the largest file. So when we know
 * which episode was requested, the file whose name says that episode wins outright; only a pack with no
 * readable episode names falls back to size.
 */
function pickFile(files, want, requireExact = false) {
  const sizeOf = (f) => Number(f && (f.size !== undefined ? f.size : f.length)) || 0;
  const usable = (files || []).filter((f) => f && sizeOf(f) > 10e6 && f.id !== undefined);
  if (!usable.length) return null;
  const videos = usable.filter((f) => VIDEO_EXT.test(String(f.path || '')));
  const pool = videos.length ? videos : usable;
  const s = Number(want && want.season); const e = Number(want && want.episode);
  if (s > 0 && e > 0) {
    const exact = (requireExact ? videos : pool).filter((f) => matchesEpisodeFile(f.path, want));
    if (exact.length) return exact.sort((a, b) => sizeOf(b) - sizeOf(a))[0];
    if (requireExact || pool.some(f => episodeOfPath(f.path)?.season > 0)) return null;
  }
  return pool.sort((a, b) => sizeOf(b) - sizeOf(a))[0];
}

/** Read the episode number out of a filename: S01E04, s1e4, 1x04, x01x04, "Episode 4" as a last resort. */
function episodeOfPath(path) {
  const p = String(path || '').toLowerCase();
  let m = /s(\d{1,2})[\s._-]*e(?:p)?[\s._-]*(\d{1,3})/.exec(p);
  if (!m) m = /(\d{1,2})x(\d{1,3})/.exec(p);
  if (!m) m = /x(\d{1,2})x(\d{1,3})/.exec(p);
  if (!m) m = /^(\d{1,2})\.(\d{2,3})\.\s+/.exec(p.split(/[\\/]/).pop());
  if (!m) m = /(?:^|[^\d])(?:episode|ep|cap)[ ._-]?(\d{1,3})(?:$|[^\d])/.exec(p);
  if (!m) return null;
  return m.length === 3 ? { season: Number(m[1]), episode: Number(m[2]) } : { season: 0, episode: Number(m[1]) };
}

function matchesEpisodeFile(filename, want) {
  const episode = episodeOfPath(filename);
  return !!episode && episode.season === Number(want?.season) && episode.episode === Number(want?.episode);
}

/** One POST against the engine. Never throws: a dead engine is a fact, not an exception. */
function enginePost(path, body, timeoutMs) {
  return new Promise((resolve) => {
    let url, payload;
    try { url = new URL(ENGINE + path); payload = Buffer.from(JSON.stringify(body)); } catch (e) { return resolve({ error: 'bad TORR_URL: ' + e.message }); }
    const req = ELIB.request(url, {
      method: 'POST',
      timeout: timeoutMs || PROBE_TIMEOUT_MS,
      headers: { 'content-type': 'application/json', 'content-length': payload.length },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 400) return resolve({ error: 'engine HTTP ' + res.statusCode, body: text.slice(0, 200) });
        try { resolve({ json: JSON.parse(text) }); } catch (e) { resolve({ text: text.slice(0, 400) }); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ error: 'engine timeout' }); });
    req.on('error', (e) => resolve({ error: 'engine unreachable: ' + (e.code || e.message) }));
    req.end(payload);
  });
}

/**
 * Torrents a viewer is watching, kept open on the engine.
 *
 * TorrServer idle-closes a torrent `TorrentDisconnectTimeout` (600 s here) after its last reader, and
 * the engine log shows it doing exactly that ten minutes into a film: `Torrent close by timeout …`
 * followed by `Close cache for: …`. The player is still reading, but the reader on the hub's side is
 * the one the engine counts, and between the hub's probe and the player's first bytes there is a gap
 * the engine treats as disinterest. Re-adding is idempotent and a one-byte read counts as activity, so
 * anything recently handed out gets both on a timer. Without this the picture stops in the middle of a
 * scene and the household blames the internet.
 */
const warm = new Map(); // hash -> { link, fileId, until }
const WARM_KEEP_MS = Number(process.env.GATEWAY_KEEPWARM_MS || 20 * 60e3);
const WARM_INTERVAL_MS = Math.max(15e3, Number(process.env.GATEWAY_KEEPWARM_INTERVAL_MS || 120e3));
// The real read that keeps a reader warm. Small enough to be free on a slow swarm, big enough that the
// engine's own cache window (PreloadCache/ReaderReadAHead) has something in it to serve the next seek.
const TOUCH_BYTES = Math.max(1, Number(process.env.GATEWAY_TOUCH_BYTES || 262144));
const TOUCH_TIMEOUT_MS = Math.max(2000, Number(process.env.GATEWAY_TOUCH_TIMEOUT_MS || 8000));
function keepWarm(hash, link, fileId) {
  if (!hash || !link) return;
  warm.set(hash, { link, fileId, until: Date.now() + WARM_KEEP_MS });
}

/**
 * Who is reading a torrent through this hub right now, keyed `hash:fileId`.
 *
 * The engine counts readers, not connections, and it keeps one sequential cache per torrent. That makes
 * the heartbeat a hazard: a second reader at offset 0 during playback drags that cache backwards and the
 * viewer starves at a point they had already passed (measured: two concurrent `/play` readers on one
 * torrent, each cut off at ~3.3 MB). So the heartbeat has to know when it is redundant, and the only
 * honest way to know is to count the reads this hub is itself serving.
 */
const reading = new Map(); // 'hash:fileId' -> count
function rkey(hash, fileId) { return String(hash) + ':' + String(fileId); }
function readBegin(hash, fileId) {
  if (!hash) return () => {};
  const k = rkey(hash, fileId);
  reading.set(k, (reading.get(k) || 0) + 1);
  return () => readEnd(hash, fileId);
}
function readEnd(hash, fileId) {
  if (!hash) return;
  const k = rkey(hash, fileId);
  const n = (reading.get(k) || 0) - 1;
  if (n > 0) reading.set(k, n); else reading.delete(k);
}
/** Any open read on this hash, whatever file inside it. */
function isReading(hash) {
  if (!hash) return false;
  const prefix = String(hash) + ':';
  for (const k of reading.keys()) if (k.startsWith(prefix)) return true;
  return false;
}

/**
 * A small real read: re-open the torrent and pull `bytes` of it, then hang up.
 *
 * `Range: bytes=0-0` looked clever and was not: the engine counted the request, and in practice a
 * zero-length read did not reliably bring a timed-out torrent back with its cache attached. Reading
 * 256 KB is the same order of cost and leaves those bytes in the engine's cache, which is also what a
 * player pressing play a second later wants. Latency is logged the same way a real read is, so one grep
 * of `PROXY TTFB` shows every engine first-byte measurement this box has ever made.
 */
function touchPlay(hash, fileId, bytes) {
  if (!hash || fileId === undefined || fileId === null) return;
  const want = Math.max(1, Number(bytes) || TOUCH_BYTES);
  const t0 = Date.now();
  try {
    const req = ELIB.get(ENGINE + engineStreamPath(hash, fileId),
      { timeout: TOUCH_TIMEOUT_MS, headers: { Range: 'bytes=0-' + (want - 1) } }, (res) => {
        // A torrent in the engine's own listing is not a promise that its read route works. An engine left
        // running for days can still name a copy as resident and refuse the stream for it — an older build
        // whose path spelling moved, or one that quietly dropped the torrent while keeping its metadata.
        // Read as "still warm", that made this hub re-open a route that answers nothing once per interval,
        // each attempt holding a socket for the full touch timeout, while the viewer was told the copy was
        // ready. A refused read is evidence about this torrent, so it goes cold and says why; a timeout is
        // treated the same way below.
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          noteCold(hash, Date.now() - t0,
            'the engine lists this copy but refuses to stream it (HTTP ' + res.statusCode + ')');
          log('PROXY FAIL', 'phase=headers', 'cause=keepwarm-refused', 'status=' + res.statusCode,
            'elapsed=' + (Date.now() - t0) + 'ms', 'hash=' + String(hash).slice(0, 12));
          return;
        }
        let got = 0;
        res.on('data', (c) => {
          got += c.length;
          if (got >= want) res.destroy(); // all we asked for; do not sit on the reader
        });
        res.on('close', () => {
          log('PROXY TTFB', 'hash=' + String(hash).slice(0, 12), 'file=' + fileId,
            'ms=' + (Date.now() - t0), 'bytes=' + got, 'note=keepwarm');
        });
        res.on('error', () => {});
      });
    req.on('error', (e) => log('PROXY FAIL', 'phase=headers', 'cause=keepwarm',
      'elapsed=' + (Date.now() - t0) + 'ms', 'hash=' + String(hash).slice(0, 12), e.message));
    req.on('timeout', () => {
      req.destroy();
      log('PROXY FAIL', 'phase=headers', 'cause=keepwarm-timeout',
        'elapsed=' + (Date.now() - t0) + 'ms', 'hash=' + String(hash).slice(0, 12));
      noteCold(hash, Date.now() - t0, 'the engine opened no stream for this copy within '
        + TOUCH_TIMEOUT_MS + 'ms');
    });
  } catch (e) { /* engine down; the next resolve() reports it properly */ }
}

/**
 * Hashes the engine has recently failed to answer, so the next Play press can say so honestly instead
 * of handing out a link that will sit on a dead socket for the length of the client's patience.
 */
const cold = new Map(); // hash -> { until, waitedMs, at, tries }
const COLD_MS = Number(process.env.GATEWAY_COLD_MS || 90000);
/**
 * Remember that the engine could not answer for this torrent.
 *
 * The penalty grows with every time it happens. A swarm that has been asked four times in an evening and
 * produced no header on any of them does not need ninety more seconds, it is a torrent this box cannot
 * reach tonight, and offering it again as the first choice is how "it buffers again" becomes the
 * household's description of the product. The ceiling stays well short of a day because a swarm can gain
 * a peer at any moment, and nothing here forbids the copy: it stops it being chosen automatically.
 */
function noteCold(hash, waitedMs, reason) {
  if (!hash) return;
  const key = String(hash);
  const prev = cold.get(key);
  const tries = ((prev && prev.tries) || 0) + 1;
  const penalty = Math.min(MISS_DEAD_MS, COLD_MS * Math.pow(2, Math.min(4, tries - 1)));
  cold.set(key, {
    until: Date.now() + penalty, waitedMs: Math.round(waitedMs || 0), at: Date.now(),
    tries: tries, penaltyMs: penalty,
    // Which kind of no-answer this was, in the words the play picker quotes. `null` is the common case:
    // the engine would not answer the request at all.
    reason: reason ? String(reason) : null,
  });
}
/** A torrent that has produced bytes since is not cold, and the next press should not be told it is. */
function clearCold(hash) {
  if (hash) cold.delete(String(hash));
}
/**
 * Somebody outside this file — normally the read-ahead buffer, which is the component that actually touches
 * the engine's bytes — has proof that this copy cannot be streamed right now. Same escalating penalty a
 * timeout gets, with the reporter's reason attached so the viewer's answer can quote it instead of saying
 * "warming" forever.
 */
function markUnfetchable(hash, reason) {
  noteCold(hash, 0, reason || 'a reader was refused for this copy');
}
function isCold(hash) {
  if (!hash) return null;
  const c = cold.get(String(hash));
  if (!c) return null;
  if (c.until < Date.now()) { cold.delete(String(hash)); return null; }
  return c;
}

setInterval(async () => {
  const now = Date.now();
  // Both side-maps only ever get NEW entries: `prepared` grows one per title this box has ever
  // touched (six-hour TTLs are checked on read, never swept) and `cold` expires only if the same
  // hash is asked about again. A long-lived hub would otherwise carry every torrent it ever met.
  for (const [k, p] of prepared) {
    if (!p) { prepared.delete(k); continue; }
    const life = String(k).startsWith('miss:') ? (p.ttl || MISS_DEAD_MS) : 6 * 3600e3;
    if (now - (Number(p.at) || 0) > life) prepared.delete(k);
  }
  for (const [h, c] of cold) if (c.until < now) cold.delete(h);
  for (const [hash, w] of warm) {
    if (w.until < now) { warm.delete(hash); continue; }
    // Why the re-add is conditional: a torrent the engine still lists is carried whether or not it is
    // re-added, and the re-add of a carried torrent is its slowest question — measured holding the socket
    // open for thirty against a four-millisecond get — repeated for every warm copy every two minutes,
    // which is the storm the engine's growing list was measured under. The list says whether the engine
    // still carries it; the read below is the activity that keeps it warm. An engine that did not answer
    // the list gets the add exactly as before.
    const held = await engineHolds(hash);
    if (!held) engineAdd(w.link, 3000);
    // A viewer mid-film already has a reader on this torrent, and a second reader at offset 0 makes the
    // engine's sequential cache jump backwards — the player then starves at a point it had already
    // passed. Their own connection is the heartbeat, so `add` alone is enough while they watch.
    // Nobody watching is the case that used to break: the engine closed the torrent 600 s after the
    // last reader, and the next press paid a cold reopen measured at 19-108 s. That one gets a real read.
    if (!isReading(hash) && !isCold(hash)) touchPlay(hash, w.fileId, TOUCH_BYTES);
  }
}, WARM_INTERVAL_MS).unref();

const PUMP_BYTES = Math.min(64e6, Math.max(0, Number(process.env.GATEWAY_PUMP_MB || 24) * 1048576));
/**
 * Pull the first chunk of a file into the engine's cache the moment we hand a URL to a viewer.
 *
 * A cold torrent answers its first megabytes at 0.3 Mbps while it is still handshaking with the rest
 * of the swarm, so the player gets ~28 s of picture, drains the buffer and stalls — which is exactly
 * what the viewer reads as "this app buffers all the time". The engine caches whatever a reader asked
 * for, so one sequential read from offset 0 buys the player a cushion before it starts. Fire and
 * forget, capped by the file size and by the byte target.
 */
function pump(hash, fileId, fileSize) {
  if (!hash || fileId === undefined) return;
  const target = Math.min(PUMP_BYTES, Number(fileSize) > 0 ? Number(fileSize) : PUMP_BYTES);
  if (target < 1048576) return;
  try {
    const req = ELIB.get(ENGINE + engineStreamPath(hash, fileId),
      { timeout: 60e3, headers: { Range: 'bytes=0-' + (target - 1) } }, (res) => {
        let got = 0;
        res.on('data', (c) => { got += c.length; if (got >= target) { res.destroy(); } });
        res.on('error', () => {});
      });
    req.on('error', () => {});
    req.on('timeout', () => req.destroy());
  } catch (e) { /* the engine is down; resolve() has already said so in words */ }
}

/**
 * Ask the engine to take a torrent and wait until it names the files inside.
 *
 * Two engine facts that shape this. `GET /stream?link=…` blocks until the swarm has answered, which
 * is far too slow to sit in front of a Play button; `POST /torrents {action:"add"}` followed by
 * `{action:"get"}` returns at once and metadata lands a few seconds later, so that is what we poll.
 * And a torrent that contains a folder numbers its files from 1, because index 0 is the folder —
 * asking `/play/<hash>/0` on such a torrent is a 404, so the file id always comes from the engine.
 */
/**
 * One engine conversation per torrent, shared by everyone who asks.
 *
 * Without this the hub stampededed its own engine. A Play press that finds the metadata not there
 * yet calls prepare() again, the title page's warm calls it at the same moment, and each call opened
 * its own `add` — which is the one engine call that is slow (a cold magnet takes the engine 10-20 s
 * to answer, and it answers its other endpoints in a millisecond). Four seats, a warm and a retry
 * was six concurrent adds for the same torrent, each with a three-second patience of its own, and
 * every one of them timed out and blacklisted a copy the engine was still reading.
 */
const preparing = new Map(); // ckey -> engine conversation and recent peer evidence
/** How many different torrents may be `add`ed to the engine at once. */
const ADD_CONCURRENCY = Math.max(1, Number(process.env.GATEWAY_ADD_CONCURRENCY || 2));
let addBusy = 0;
const addWaiting = [];
/** Take one of the engine's add slots; the returned function gives it back. */
function addSlot() {
  return new Promise((grant) => {
    const take = () => {
      addBusy++;
      grant(() => {
        addBusy--;
        const next = addWaiting.shift();
        if (next) next(); // hand the slot straight to whoever was waiting for it
      });
    };
    if (addBusy < ADD_CONCURRENCY) take();
    else addWaiting.push(take);
  });
}

async function prepare(source, budgetMs, want) {
  const hash = hashOf(source);
  if (!hash) return null;
  // The chosen file inside a season pack depends on which episode was asked for, so the cache entry is
  // keyed by that too — otherwise E04 plays whatever file E01 cached.
  const ws = Number(want && want.season); const we = Number(want && want.episode);
  const exact = !!source._exactEpisode && ws > 0 && we > 0;
  const ckey = ws > 0 && we > 0 ? hash + ':' + ws + ':' + we + (exact ? ':exact' : '') : hash;
  const hit = prepared.get(ckey);
  if (hit && Date.now() - hit.at < 6 * 3600e3) {
    // The file list stays valid for hours, the engine's *open torrent* does not: it closes 600 s after
    // its last reader. Serving a cached `/play/<hash>/<id>` for a torrent the engine has already shut
    // down is how a player ends up sniffing an empty body. Wake it, and keep it warm from now on.
    // The wake-up read is skipped when something is already reading this hash — then the torrent is by
    // definition open, and a fresh reader at offset 0 would only knock the sequential cache around.
    if (hit.link) {
      keepWarm(hash, hit.link, hit.fileId);
      if (!isReading(hash)) touchPlay(hash, hit.fileId, TOUCH_BYTES);
    }
    return hit;
  }
  const failed = prepared.get('miss:' + hash);
  // The blacklist expires by kind of failure, not by one global timer.
  if (failed && Date.now() - failed.at < (failed.ttl || MISS_DEAD_MS)) return null;

  // One conversation with the engine per torrent, whatever number of callers want it.
  if (budgetMs === 0) return { hash, error: 'metadata still arriving', kind: 'waiting' };
  let pending = preparing.get(ckey);
  if (!pending) {
    pending = { startedAt: Date.now(), connectingAt: 0 };
    pending.promise = prepareTorrent(source, hash, ckey, want, exact, pending);
    preparing.set(ckey, pending);
    pending.promise.finally(() => { if (preparing.get(ckey) === pending) preparing.delete(ckey); });
  }
  // Each caller waits only as long as it is allowed to. The conversation carries on either way, so a
  // press that ran out of time is not a verdict on the torrent: the next one — the viewer's own retry,
  // a second and a half later — joins the same conversation and reads its answer instead of being told
  // the engine had already failed. That mislabel was costing a whole extra press per cold copy.
  const mine = Math.max(300, budgetMs || PREPARE_BUDGET_MS);
  const settled = await Promise.race([
    pending.promise.then((v) => ({ done: true, v })).catch(() => ({ done: true, v: null })),
    new Promise((res) => {
      const t = setTimeout(() => res({ done: false }), mine);
      if (t.unref) t.unref();
    }),
  ]);
  if (settled.done) return settled.v;
  // Not a failure and not a success: the engine is answering this torrent, this press just is not
  // allowed to keep waiting. Deliberately not written to the miss blacklist — the conversation below
  // records the real outcome when the engine gives one.
  return { hash, error: 'metadata still arriving', kind: 'waiting' };
}

/**
 * Add this torrent to the engine and wait for it to name the files inside, then record what the
 * engine said — the good answer in `prepared`, the bad one in the miss blacklist, once per torrent.
 */
async function prepareTorrent(source, hash, ckey, want, exact, pending) {
  // Prefer the magnet when the addon gave us one (it carries trackers), and fall back to the bare
  // hash, which the engine resolves over the DHT — slower, but it works.
  const link = String(source.url || source.link || source.magnet || '').trim() || hash;
  // Whether the engine already holds this torrent. `prepared` is keyed by the episode a pack was
  // resolved for, so any key that starts with this hash is an answer about the same torrent.
  let known = prepared.has(hash);
  if (!known) for (const k of prepared.keys()) if (k.startsWith(hash + ':')) { known = true; break; }
  // `add` is fired, never awaited. It is the engine's slowest call by far — a cold magnet takes ten to
  // twenty seconds to answer, and a torrent this engine already holds was measured holding the socket
  // open for thirty while `/torrents {action:get}` answered about it in four milliseconds. Waiting for
  // the add before the first poll is what made a warm pack look unreachable: the press's whole gateway
  // budget went into a call whose answer the poll below does not need.
  let addFired = false;
  const fireAdd = () => {
    if (addFired) return;
    addFired = true;
    // A quiet engine is not an unasked-for one: if this hash's last add ended in an info timeout moments
    // ago, firing another now buys the same silence at full price. Hold, and let the poll below keep
    // watching the swarm; the hold expires so a later press can still ask again.
    if (infoTimedOutAt.has(hash)) {
      const heldFor = Date.now() - infoTimedOutAt.get(hash);
      if (heldFor < ADD_HOLD_MS) {
        log('GATEWAY ADD HOLD', 'hash=' + String(hash).slice(0, 12),
          'info timed out ' + Math.round(heldFor / 1000) + 's ago');
        return;
      }
    }
    (async () => {
      const releaseAdd = await addSlot();
      try {
        await engineAdd(link, ADD_WAIT_MS);
      } catch (e) {
        infoTimedOutAt.set(hash, Date.now());
        log('GATEWAY ADD FAIL', 'hash=' + String(hash).slice(0, 12), e.message);
      } finally {
        releaseAdd();
      }
    })();
  };
  // Our memory of having asked is not the engine's memory of holding. Measured: the same magnets re-added
  // every two minutes while the engine's list grew past nine hundred entries, and the re-add of a torrent
  // the engine already carries is its slowest question — measured holding the socket open for thirty while
  // `get` answered about it in four milliseconds. The engine's own list answers whether it still feeds this
  // hash, so a re-press inside the cache window costs one memory lookup instead of an add. Only "no", or
  // "the list did not answer", fires one: skipping on a guess is how a torrent never added ends up never
  // played.
  if (!known) known = await engineHolds(hash);
  if (!known) fireAdd();

  // The engine's clock, not the press's: this is where the metadata actually lands, and a Play press
  // that gave up two seconds ago should find the answer here rather than start a third add.
  const startedAt = Date.now();
  let deadline = startedAt + WARM_BUDGET_MS;
  // One extension of the clock, granted only on evidence that this swarm is arriving. Measured after the
  // BEP 3 fixes: on a healthy swarm the first peer bitfield lands 12-14 s after the add and 8 MB of verified
  // bytes exist by 12-20 s, while this budget expired at 15 s -- so the press answered "still warming", the
  // panel retried, and the retry paid the whole ramp again (six refused seats is where a 57 s cold press
  // comes from). A copy whose peers are handing over pieces gets one more window; a dead one still fails
  // fast enough that the walk can move on to another source.
  const WARM_EXTEND_MS = Number(process.env.GATEWAY_WARM_EXTEND_MS || 10000);
  let extendedBy = 0;
  let extended = false;
  let lastError = 'metadata not resolved';
  let sawFiles = 0;        // did the engine ever show us the contents of this torrent
  let answered = false;    // did the engine reply to any question about this torrent at all
  // What the engine says about its own swarm while it works (`scenix.swarm`, stable across both API
  // dialects in this repo's engine). Without it, "the copy never played" has two completely different
  // causes — the engine never looked, or trackers answered and nobody holds the pieces — and the R18
  // post-mortem had to guess between them from a log line that said `0 files`.
  let swarm = null;
  let engineFailed = false; // did the engine itself stop answering mid-prepare
  do {
    // An entry in `prepared` can outlive what the engine remembers (a restart between two presses).
    // If the first polls show it has no file list, ask it to add the torrent after all — once.
    if (!addFired && !sawFiles && Date.now() > startedAt + 1500) fireAdd();
    const r = await engineStatus(hash, GET_POLL_MS);
    if (r.json) {
      answered = true;
      if (r.json.scenix && r.json.scenix.swarm) swarm = r.json.scenix.swarm;
      const files = filesOf(r.json);
      if (exact && !files.length && (Number(r.json.total_peers) > 0 || Number(swarm?.peers) > 0)) {
        pending.connectingAt = Date.now();
      }
      sawFiles = Math.max(sawFiles, files.length);
      if (!extended && WARM_EXTEND_MS > 0 && swarm && deadline - Date.now() < 3000
          && ((swarm.pieceIn || 0) > 0 || (swarm.unchoked || 0) > 0 || (swarm.reqOut || 0) > 0)) {
        extended = true;
        extendedBy = WARM_EXTEND_MS;
        deadline += extendedBy;
        log('GATEWAY WARM EXTEND', 'hash=' + String(hash).slice(0, 12), 'by=' + extendedBy,
          'peers=' + (swarm.peers || 0), 'unchoked=' + (swarm.unchoked || 0),
          'pieces=' + (swarm.pieceIn || 0), 'metadata=' + (sawFiles ? 'landed' : 'pending'));
      }
      const chosen = pickFile(files, want, exact);
      if (chosen) {
        const sizeOf = (f) => Number(f.size !== undefined ? f.size : f.length) || 0;
        const out = {
          hash,
          fileId: chosen.id,
          fileName: String(chosen.path || '').split('/').pop(),
          fileSize: sizeOf(chosen),
          // The engine's real field is `total_peers` (this API version has no `connected_seeders`), and
          // it is the number that predicts whether a stream will actually flow. Read from the live
          // record rather than the addon's catalogue figure, which is minutes stale.
          seeders: Number(r.json.total_peers || 0),
          totalSize: Number(r.json.torrent_size || 0) || undefined,
          state: String(r.json.stat_string || ''),
          link, // kept so the warm timer can re-add this torrent without asking the addon again
          at: Date.now(),
        };
        prepared.set(ckey, out);
        keepWarm(hash, link, chosen.id);
        return out;
      }
      if (files.length && (exact || (want && files.some(f => episodeOfPath(f.path)?.season > 0)))) {
        return { hash, error: 'requested episode is absent from this torrent', kind: 'episode-missing' };
      }
      lastError = (r.json.stat_string || 'unknown') + ', ' + files.length + ' files';
    } else {
      lastError = r.error || 'engine said nothing';
      // Only an engine that refuses the socket outright is a down engine. A poll that ran out of its
      // own timeout means the engine is busy — most often serving a read this hub itself started —
      // and the metadata this press is waiting on is the same torrent that read is pulling. Giving up
      // on the first slow poll is what turned a busy engine into "engine has not read this copy" and
      // a 45 s blacklist on a torrent whose files arrived ten seconds later.
      if (/unreachable|bad TORR_URL/.test(lastError)) { engineFailed = true; break; }
    }
    await new Promise((res) => setTimeout(res, 600));
  } while (Date.now() < deadline);

  // A conversation that never got one answer is not a verdict on the torrent — it is a fact about how
  // busy the engine was while we were asking. It goes nowhere near the blacklist, because writing it
  // there is what made the next press (the viewer's own retry, a second later) fail from memory while
  // the engine was on its way to answering.
  if (!answered && !engineFailed) {
    log('GATEWAY SILENT', 'hash=' + String(hash).slice(0, 12),
      'asked for ' + (WARM_BUDGET_MS + extendedBy) + 'ms and the engine said nothing', lastError);
    return { hash, error: 'the engine is busy and said nothing about this copy', kind: 'busy' };
  }
  // Classify before caching, because the cache entry decides whether the next press even tries.
  // Attribution rather than a verdict: peers found, handshakes completed, requests sent, pieces received.
  // A copy that ends here with peers=0 has a supply problem; one with peers=40 and `requests` climbing while
  // `pieces` stays at zero has a wire problem. Those need different fixes and used to look identical here.
  if (swarm && !sawFiles) {
    log('GATEWAY NO PEERS', 'hash=' + String(hash).slice(0, 12),
      'peers=' + (swarm.peers || 0), 'handshakes=' + (swarm.handshakeOk || 0),
      'requests=' + (swarm.reqOut || 0), 'pieces=' + (swarm.pieceIn || 0),
      'rejected=' + (swarm.rejected || 0), 'candidates=' + (swarm.candidates || 0));
  }
  const kind = engineFailed ? 'engine' : (sawFiles === 0 ? 'waiting' : 'dead');
  if (kind === 'waiting') {
    // The engine answered, it simply has not read the file list out of the swarm yet. That is the
    // normal state of a cold copy, and it is not a verdict. It used to be written to the miss
    // blacklist for 30 s, which is what made "every play fails" self-fulfilling: the first press
    // spent its 15 s, wrote the entry, and every retry the player sent for the next half-minute was
    // refused from memory while the engine was fetching the very list the retry needed. Leave the
    // cache alone, so the next press asks again.
    log('GATEWAY WARM', 'hash=' + String(hash).slice(0, 12),
      'no file list yet, next press asks again', lastError);
    return { hash, error: lastError, kind, warming: true };
  }
  const ttl = kind === 'engine' ? MISS_ENGINE_MS : MISS_DEAD_MS;
  prepared.set('miss:' + hash, { error: lastError, at: Date.now(), ttl, kind });
  log('GATEWAY WAIT', 'hash=' + String(hash).slice(0, 12), 'kind=' + kind,
    'retryIn=' + ttl + 'ms', lastError);
  return { hash, error: lastError, kind };
}

/**
 * Get the engine started on torrents before anyone presses Play — the hub knows the candidate
 * sources when a title page opens, and the swarm needs a few seconds that the Play button does not
 * have. Fire and forget; results land in the same cache prepare() reads.
 */
function prewarm(sources, want, { estimateNeed, openingHashes, primeAt } = {}) {
  if (!ENGINE_MODE) return;
  let primed = false;
  // Metadata is the slow stage for the built-in engine, and it is a per-torrent conversation: peers have to
  // be reached, BEP 9 has to complete, and the box shares one routing table that was itself cold when this
  // started. Fanning out four conversations at once does not warm four copies in parallel -- measured on a
  // real title against the built-in engine, all four sat at "Torrent getting info, 0 files" for the whole
  // budget while the viewer's first two presses came back 503, and only the third press found a file list
  // with bytes in it. So the queue is capped at the slot count: the copies the ranking put first get the
  // whole conversation, and the queue never grows past them, so each is a complete answer instead of four
  // half-read ones. The width is a knob (`GATEWAY_PREWARM_MAX`) because I have not yet priced which width
  // is right, and it now caps the queue as well as the concurrency.
  // The default ships at 2. The fan-out above is the failure to avoid; two conversations on one routing
  // table is the width to measure before/after. The earlier A/B left both arms at 503 only because each
  // spent its presses inside a cold engine's metadata wait - this runs the width-2 arm now, against a warm
  // engine, with the meta-open budget extended to meet it.
  const slots = Math.max(1, Number(process.env.GATEWAY_PREWARM_MAX || 2));
  const ready = [];
  const seen = new Set();
  const incoming = sources || [];
  const matched = new Set();
  const confirmedEpisodes = want ? incoming.filter((source) => {
    const hash = source?._exactEpisode && hashOf(source);
    if (!hash || isCold(hash) || matched.has(hash)) return false;
    matched.add(hash);
    return true;
  }).slice(0, 2) : [];
  const ordered = openingHashes?.length
    ? openingHashes.map(hash => incoming.find(source => source?._exactEpisode && hashOf(source) === hash)).filter(Boolean)
    : [...confirmedEpisodes, ...incoming];
  for (const s of ordered) {
    if (s?.kind !== 'torrent') continue;
    const hash = hashOf(s);
    if (!hash || seen.has(hash)) continue;
    seen.add(hash);
    ready.push(s);
    if (ready.length >= slots) break;
  }
  let running = 0;
  const pump = () => {
    while (running < slots && ready.length) {
      const s = ready.shift();
      running++;
      prepare(s, WARM_BUDGET_MS, want)
        .then((r) => {
          if (r && r.hash && r.fileId !== undefined) {
            // Warm two independently matched episode copies, or one ordinary opening for other titles.
            // The remaining candidates only need metadata. Start the byte reader before ffprobe.
            if (openingHashes?.includes(r.hash) || confirmedEpisodes.includes(s) || (!confirmedEpisodes.length && !primed)) {
              primed = true;
              // A title resumed mid-film pre-rolls cold every time unless the fill starts where the viewer
              // left: the fraction of the film watched times this copy's own bytes. The FILE's size leads
              // here - a multi-file torrent's source-level figure sums siblings the film never reads, and
              // anchoring the pre-roll to it lands the fill megabytes off the byte the press asks for.
              const frac = Number(primeAt);
              const atByte = Number.isFinite(frac) && frac > 0 && frac < 1
                ? Math.floor((Number(r.fileSize) || Number(s.sizeBytes) || 0) * frac)
                : undefined;
              readahead.prime({ hash: r.hash, fileId: r.fileId }, { needMbps: estimateNeed?.(s, r), at: atByte });
            }
            media.prewarm([{ hash: r.hash, fileId: r.fileId, url: enginePlayUrl(r.hash, r.fileId) }]);
          }
        })
        .catch(() => {})
        .finally(() => { running--; pump(); });
    }
  };
  if (ready.length > slots) {
    log('GATEWAY PREWARM QUEUE', 'copies=' + ready.length, 'slots=' + slots,
      'note=metadata conversations are served in ranked order, not all at once');
  }
  pump();
}

/** The engine's own address for a copy: loopback, for processes running on this box (ffprobe, ffmpeg). */
function enginePlayUrl(hash, fileId) {
  return ENGINE + engineStreamPath(hash, fileId);
}

/** The two numbers a `/play/<hash>/<fileId>` URL carries, or nulls when it is some other URL. */
function parsePlayUrl(u) {
  const m = /\/play\/([0-9a-fA-F]{40})\/(\d+)/.exec(String(u || ''));
  return m ? { hash: m[1].toLowerCase(), fileId: Number(m[2]) } : { hash: null, fileId: null };
}

/**
 * Does the engine already hold this torrent — any file of it?
 *
 * A season pack is resolved per episode (`hash:2:35`), so `peekPrepared` for a different episode misses
 * a pack the engine is serving right now. The metadata is the expensive part and it is shared by every
 * file in the torrent; naming the file for a new episode costs one `get`. This answers the cheap
 * question the picker needs before it decides whether to wait for an addon round trip.
 */
function holds(source) {
  if (!ENGINE_MODE || !source) return false;
  const hash = hashOf(source);
  if (!hash) return false;
  if (prepared.has(hash)) return true;
  for (const k of prepared.keys()) if (k.startsWith(hash + ':')) return true;
  return false;
}

/** The prepared answer for a source, from the cache only: never asks the engine, never waits. */
function peekPrepared(source, want) {  if (!ENGINE_MODE || !source) return null;
  const hash = hashOf(source);
  if (!hash) return null;
  const ws = Number(want && want.season);
  const we = Number(want && want.episode);
  const exact = !!source._exactEpisode && ws > 0 && we > 0;
  const ckey = ws > 0 && we > 0 ? hash + ':' + ws + ':' + we + (exact ? ':exact' : '') : hash;
  let hit = prepared.get(ckey) || (!exact && prepared.get(hash));
  if (!hit && !(ws > 0 && we > 0)) {
    // A season pack is keyed by the episode it was resolved for (`hash:1:4`), and a title page asks
    // about the show. Any file inside that torrent answers "which copy is this", which is all the
    // track cache needs. A Play press names the episode and gets the exact key above instead.
    for (const [k, v] of prepared) {
      if (k.startsWith(hash + ':')) { hit = v; break; }
    }
  }
  return hit && hit.fileId !== undefined && Date.now() - hit.at < 6 * 3600e3 ? hit : null;
}

function episodeConnecting(source, want) {
  if (!ENGINE_MODE || !source?._exactEpisode || !want) return false;
  const hash = hashOf(source);
  if (!hash || isCold(hash)) return false;
  const active = preparing.get(hash + ':' + want.season + ':' + want.episode + ':exact');
  const now = Date.now();
  return !!active && now - active.connectingAt < 3000 && now - active.startedAt < WARM_BUDGET_MS;
}

/**
 * A URL the *client* can open. `TORR_URL` is what this process uses, and on a hub that shares its box
 * with the engine that is loopback — perfect for us, meaningless to a TV. When the engine is local we
 * hand out the same host the client reached us on (LAN address, Tailscale address, whatever it was);
 * when the engine is another machine we hand out that machine's address as configured. `TORR_PUBLIC_URL`
 * overrides both, for an engine behind a reverse proxy or a different port.
 */
function clientBaseUrl(clientOrigin) {
  if (PUBLIC_ENGINE) return PUBLIC_ENGINE;
  const u = new URL(ENGINE);
  // Any 127/8 loopback form, not just the literal string: a hostname is the whole match, so the
  // alternation has to stay inside the group and the anchor has to sit outside it.
  const local = u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]'
    || u.hostname === '0.0.0.0' || /^127\.\d+\.\d+\.\d+$/.test(u.hostname);
  if (clientOrigin && local) {
    try {
      // Keep the scheme the client used as well as its host: a TLS proxy that terminated https must not
      // have its stream URL rewritten back to http, or the browser blocks it as mixed content.
      const c = new URL(clientOrigin);
      u.hostname = c.hostname;
      if (c.protocol === 'https:' || c.protocol === 'http:') u.protocol = c.protocol;
    } catch (e) { /* keep the configured origin */ }
  }
  return (u.protocol + '//' + u.host).replace(/\/+$/, '');
}

/**
 * Turn a torrent source into a URL the client can simply play. Returns null when there is nothing to
 * gateway (off, not a torrent, or the engine could not name the file) — the normal case, in which the
 * caller hands over the magnet exactly as before.
 *
 * Async because the file id comes from the engine.
 */
/**
 * The gateway answer for one source, with the reason when there is no answer.
 *
 * A bare `null` covers four very different situations — the gateway is off, the engine is down, the
 * addon never handed us a hash, or TorrServer has not finished reading this torrent's metadata — and
 * one log line that blames "no torrent engine" for all four is how an operator ends up restarting a
 * service that was fine. It also carries what the engine learned about the torrent: `seeders` is
 * `connected_seeders` from a live engine, which is the only honest preview of whether this link can
 * put bytes on the wire before a viewer finds out.
 */
async function resolve(source, opts = {}) {
  if (REQUESTED_MODE === 'off') return { url: null, reason: 'gateway off' };
  if (!ENGINE_MODE) return { url: null, reason: 'unknown GATEWAY value "' + REQUESTED_MODE + '": expected off, http or auto' };
  if (!source) return { url: null, reason: 'no source' };
  if (source.kind !== 'torrent') return { url: null, reason: 'not a P2P source' };
  if (!hashOf(source)) return { url: null, reason: 'addon gave no magnet or info hash' };
  // Ask the engine directly rather than trusting the 30s cache: right after a deploy the cache still
  // says "not checked", and a TV handed a magnet cannot play anything at all.
  if (!(await ready())) {
    return { url: null, reason: 'engine not answering at ' + ENGINE + (engineSeen.note ? ' (' + engineSeen.note + ')' : '') };
  }
  const info = await prepare(source, opts.budgetMs, opts.want);
  if (!info) {
    // `prepare` returns null only when an earlier attempt is still being honoured, so the honest reason
    // is that earlier attempt: what the engine said, and when it may be asked again.
    const miss = prepared.get('miss:' + hashOf(source));
    const waited = miss ? Math.round((Date.now() - miss.at) / 1000) : 0;
    return {
      url: null,
      reason: miss
        ? 'engine already tried this copy' + (miss.error ? ' (' + miss.error + ')' : '')
          + ', asked again in ' + Math.max(0, Math.ceil(((miss.ttl || MISS_DEAD_MS) - waited * 1000) / 1000)) + 's'
        : 'no info hash to serve',
    };
  }
  if (info.error || info.fileId === undefined) {
    if (info.kind === 'episode-missing') return { url: null, reason: info.error, code: info.kind };
    return { url: null, reason: 'engine has not read this copy (' + (info.error || 'no file list') + ')' };
  }
  return {
    // The path is part of the address we hand out, and it belongs to the engine's dialect. A hardcoded
    // `/play/…` here was a 404 for anyone running a current-release TorrServer: the hub pre-buffered the
    // copy fine (it reads through its own dialect-aware path) while the URL it gave the player pointed at a
    // route that engine does not serve, which is exactly "the hub says it is ready, the screen shows black".
    url: clientBaseUrl(opts.clientOrigin) + engineStreamPath(info.hash, info.fileId),
    hash: info.hash,
    fileId: info.fileId,
    fileName: info.fileName,
    fileSize: info.fileSize,
    seeders: info.seeders,
    state: info.state,
  };
}

async function gatewayUrl(source, opts = {}) {
  return (await resolve(source, opts)).url;
}

function statusNote() {
  if (REQUESTED_MODE === 'off') return 'gateway off: P2P copies are handed to the client as links';
  if (ENGINE_MODE) {
    if (engineSeen.ok) {
      return ENGINE_KIND === 'builtin'
        ? 'P2P copies served as seekable HTTP by this hub\'s own engine at ' + ENGINE
        : 'P2P copies served as seekable HTTP by the engine at ' + ENGINE;
    }
    return 'no engine answering' + (engineSeen.note ? ' (' + engineSeen.note + ')' : '');
  }
  return 'unknown GATEWAY value "' + REQUESTED_MODE + '": expected off, http or auto';
}

/** Facts for /healthz, so an operator sees a dead engine instead of guessing. */
function status() {
  const now = Date.now();
  let coldCount = 0;
  for (const [, c] of cold) if (c.until > now) coldCount++;
  return {
    mode: REQUESTED_MODE,
    enabled: ENGINE_MODE,
    engine: ENGINE_MODE ? ENGINE : null,
    // Which engine a viewer's bytes are actually going through — theirs or ours — and where ours keeps its
    // pieces, because "the hub is streaming slowly" is answered by different commands in each case.
    engineKind: ENGINE_MODE ? ENGINE_KIND : null,
    // Which of the two engine APIs the bytes are actually flowing through. An operator running the current
    // TorrServer release needs to see this, because "port 8090 is open" no longer means anything.
    api: ENGINE_MODE && ENGINE_KIND ? DIALECT : null,
    builtinCache: BUILTIN_CACHE,
    builtinTries,
    // How many probes in a row our own engine has missed without being called lost, and when we last spent
    // the budget to start it. Without these two the log shows `exited with 0` and nothing about why.
    builtinMisses,
    builtinGaveUpAt: builtinGaveUpAt ? new Date(builtinGaveUpAt).toISOString() : null,
    reachable: Date.now() - engineSeen.at < CHECK_TTL_MS ? engineSeen.ok : null,
    note: statusNote(),
    prepared: prepared.size,
    // The keep-warm answer to "why did the picture stop mid-scene": which torrents are being held open,
    // which are being read by a viewer right now, and which the engine recently failed to answer.
    warmHashes: warm.size,
    warmIntervalMs: WARM_INTERVAL_MS,
    warmKeepMs: WARM_KEEP_MS,
    touchBytes: TOUCH_BYTES,
    reading: Array.from(reading.keys()).map((k) => k.split(':')[0].slice(0, 12)),
    coldHashes: coldCount,
  };
}

/**
 * Is this address an engine in the shape this file speaks?
 *
 * A listening port is not enough. The current TorrServer release answers `/` with a redirect to its own
 * web UI and moved the torrent API under `/api/`, so "something is on 8090" is true of an engine that can
 * never return a file list — and a hub that trusts that answer hands viewers a copy that fails after the
 * first byte. Asking for a file list of a hash we do not care about costs one round trip and answers the
 * only question that matters: will this engine talk to us.
 */
async function probeAt(base, timeoutMs) {
  const none = { ok: false, note: 'no address', dialect: 'matrix' };
  if (!base) return none;
  const to = timeoutMs || PROBE_TIMEOUT_MS;
  const lib = /^https:/i.test(base) ? https : http;
  const hello = await new Promise((resolve) => {
    const req = lib.get(base + '/', { timeout: to }, (res) => {
      res.resume();
      resolve(res.statusCode >= 400 ? 'HTTP ' + res.statusCode : 'ok');
    });
    req.on('timeout', () => { req.destroy(); resolve('timeout'); });
    req.on('error', (e) => resolve(e.code || e.message));
  });
  if (hello !== 'ok') return { ok: false, note: hello, dialect: 'matrix' };
  // Does it speak the action-style API this file was written against?
  const matrix = await new Promise((resolve) => {
    // Ask for the LIST, not a get of a made-up hash: a current TorrServer (MatriX 147.x) answers
    // POST /torrents {action:'get',hash:'0'*40} with 404 for an unknown hash, so this probe reported a
    // healthy engine as "not a torrent engine in either API". {action:'list'} answers 200 + JSON on every
    // healthy matrix engine (an empty array when idle), so detection no longer depends on a hash the engine
    // has never seen. Verified live on .24 2026-12-10: list=200, bogus-get=404, real-get=200.
    const payload = Buffer.from(JSON.stringify({ action: 'list' }));
    const req = lib.request(base + '/torrents', {
      method: 'POST', timeout: to,
      headers: { 'content-type': 'application/json', 'content-length': payload.length },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode >= 400) return resolve(false);
        try { JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(true); }
        catch (e) { resolve(false); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end(payload);
  });
  if (matrix) return { ok: true, note: '', dialect: 'matrix' };
  // Or the REST API of the current release? One GET of the torrent list answers that, and answering it is
  // what makes the difference between "engine not answering" for every title on the shelf and a working hub.
  const modern = await new Promise((resolve) => {
    const req = lib.get(base + '/api/torrents', { timeout: to }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode >= 400) return resolve(false);
        try { JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(true); }
        catch (e) { resolve(false); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
  if (modern) return { ok: true, note: '', dialect: 'modern' };
  return { ok: false, note: 'answered on the port but not as a torrent engine in either API', dialect: 'matrix' };
}

let builtinProc = null;
let builtinUrl = '';
let builtinTries = 0;
let builtinNote = '';
let builtinStarting = null;
// Consecutive probes a live built-in engine may fail before we call it lost, and when we are allowed to try
// starting one again after giving up. Both exist for the same reason: an engine under load can miss a probe
// it would otherwise answer, and a supervisor that treats one miss as death sends SIGTERM to a process that
// is still serving bytes, then spends its spawn budget on a resurrection it will refuse to attempt again for
// the rest of the hub's life. Measured on a forced-builtin run: misses arrived every ~30 s (the probe
// interval), each producing `exited with 0` -- our own signal -- and every later press answered 503.
const MISSES_BEFORE_LOST = Number(process.env.GATEWAY_BUILTIN_MISSES || 2);
const SPAWN_RETRY_AFTER_MS = Number(process.env.GATEWAY_SPAWN_RETRY_MS || 120e3);
let builtinMisses = 0;
let builtinGaveUpAt = 0;
// How long our own engine has to have been running for its death to count as an accident rather than a fact
// about this machine. The old rule required five minutes, which meant a supervisor that had killed a busy but
// healthy engine on one missed probe had no budget left to bring it back for the rest of the evening.
const BUILTIN_EARNED_RETRY_MS = Number(process.env.GATEWAY_BUILTIN_EARNED_MS || 60e3);

function adoptEngine(url, kind, dialect) {
  const next = String(url || '').replace(/\/+$/, '');
  const nextDialect = dialect === 'modern' ? 'modern' : 'matrix';
  const changed = next !== ENGINE || kind !== ENGINE_KIND || nextDialect !== DIALECT;
  ENGINE = next;
  DIALECT = kind ? nextDialect : 'matrix';
  ELIB = /^https:/i.test(ENGINE) ? https : http;
  ENGINE_KIND = kind;
  if (changed) {
    // The cached list belonged to the engine being replaced. Carrying it across the swap would let the
    // next press skip an add this engine never agreed to, and the heartbeat would read a list somebody
    // else answered.
    listCache.at = 0;
    listCache.entry = null;
  }
  // A copy prepared against the old address cannot be played by the new one: the metadata the engine loaded
  // and the `/play/{hash}/{fileId}` URL both live in that process. Without this, the first press after a
  // switch reuses a prepared entry pointing at an engine that is gone, every read returns zero bytes, and
  // the viewer is told — truthfully but uselessly — that the copy "has not handed the hub a single byte".
  if (changed && (prepared.size || warm.size)) {
    log('GATEWAY SWITCH', 'engine=' + (ENGINE || 'none'), 'kind=' + (ENGINE_KIND || 'none'),
      'api=' + (ENGINE_KIND ? DIALECT : 'none'),
      'dropping prepared=' + prepared.size + ' warm=' + warm.size + ' from the previous engine');
    prepared.clear();
    engineEpoch++;
    warm.clear();
  }
}

/** Remember why our engine stopped, and whether starting it again is worth the attempt. */
function noteBuiltinExit(code, signal) {
  const proc = builtinProc;
  const ran = proc && proc.startedAt ? Date.now() - proc.startedAt : 0;
  // An engine that ran a while and then died is worth another try; one that dies on startup is a fact
  // about this machine, and hammering it every 30 s would put noise in the log forever.
  if (ran > BUILTIN_EARNED_RETRY_MS) { builtinTries = 0; builtinGaveUpAt = 0; }
  builtinNote = 'the built-in engine exited with ' + (signal || code);
  ENGINE_KIND = null;
  // A viewer pressing Play two seconds after a crash must not be told the engine is fine because the last
  // probe said so a minute ago.
  engineSeen = { ok: false, at: Date.now(), note: builtinNote };
}

function killBuiltin() {
  const proc = builtinProc;
  if (!proc) return;
  try { proc.kill('SIGTERM'); } catch (e) { /* already gone */ }
}

process.on('exit', () => { try { builtinProc && builtinProc.kill('SIGTERM'); } catch (e) { /* dying anyway */ } });

/** Start our own engine and wait until it reports a port. Concurrent callers share one attempt. */
function startBuiltin() {
  if (builtinStarting) return builtinStarting;
  if (builtinTries >= SPAWN_TRIES) {
    // The budget exists so a machine with no working engine is not hammered every 30 s forever. It must not
    // become a life sentence: an engine that came up, served for a while, and died should be started again
    // after a pause, or one bad half-hour leaves every later press answering 503 until somebody restarts
    // the hub.
    if (builtinGaveUpAt && Date.now() - builtinGaveUpAt > SPAWN_RETRY_AFTER_MS) {
      log('GATEWAY BUILTIN RETRY', 'budget reopened after ' + Math.round((Date.now() - builtinGaveUpAt) / 1000) + 's',
        'last=' + (builtinNote || 'unknown'));
      builtinTries = 0; builtinGaveUpAt = 0; builtinNote = '';
    } else {
      if (!builtinNote) builtinNote = 'built-in engine failed to start ' + builtinTries + ' times already';
      if (!builtinGaveUpAt) builtinGaveUpAt = Date.now();
      return Promise.resolve(false);
    }
  }
  if (!fs.existsSync(BUILTIN_ENTRY)) {
    builtinNote = 'this hub has no built-in engine at ' + BUILTIN_ENTRY;
    builtinTries = SPAWN_TRIES;
    return Promise.resolve(false);
  }
  builtinTries++;
  builtinStarting = new Promise((resolve) => {
    let proc;
    try {
      fs.mkdirSync(BUILTIN_CACHE, { recursive: true });
      proc = spawn(process.execPath, [BUILTIN_ENTRY, '--port', '0', '--cache', BUILTIN_CACHE],
        { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      builtinNote = 'could not start the built-in engine: ' + e.message;
      builtinStarting = null;
      return resolve(false);
    }
    proc.startedAt = Date.now();
    builtinProc = proc;
    let settled = false;
    const finish = (ok, note) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      builtinStarting = null;
      if (!ok) { builtinNote = note || builtinNote; killBuiltin(); }
      resolve(Boolean(ok));
    };
    const timer = setTimeout(() => finish(false, 'the built-in engine did not report a port within '
      + SPAWN_WAIT_MS + 'ms'), SPAWN_WAIT_MS);
    let buffered = '';
    let announced = false;   // the readiness line is matched once, not on every chunk after it
    proc.stdout.on('data', (d) => {
      buffered += d;
      if (announced) return;
      const m = /BUILTIN ENGINE LISTENING (https?:\/\/\S+)/.exec(buffered);
      if (m) {
        announced = true;
        buffered = '';
        builtinUrl = m[1].replace(/\/+$/, '');
        adoptEngine(builtinUrl, 'builtin', 'matrix');
        log('GATEWAY BUILTIN UP', 'engine=' + builtinUrl, 'cache=' + BUILTIN_CACHE,
          'try=' + builtinTries + '/' + SPAWN_TRIES);
        finish(true);
      }
    });
    proc.stderr.on('data', (d) => {
      const text = String(d).trim();
      if (text) log('BUILTIN ENGINE', text.slice(0, 300));
    });
    proc.on('error', (e) => finish(false, 'the built-in engine could not start: ' + (e.code || e.message)));
    proc.on('exit', (code, signal) => {
      if (builtinProc === proc) { builtinProc = null; builtinUrl = ''; }
      noteBuiltinExit(code, signal);
      finish(false, builtinNote);
    });
  });
  return builtinStarting;
}

/** Refresh engine reachability in the background; callers read the cache, never block on it. */
async function checkEngine() {
  if (!ENGINE_MODE) { engineSeen = { ok: false, at: Date.now(), note: 'off' }; return false; }
  if (REQUESTED_MODE !== 'auto') {
    // `GATEWAY=http` is an explicit promise from the operator that TORR_URL is their engine, so it keeps
    // its old meaning: no process management, no second guessing about whether to start ours. It still has
    // to learn which API that engine speaks, because "their engine" is now just as likely to be the REST
    // release as the action-style one, and a single `GET /` cannot tell those apart from a mail server.
    const p = await probeAt(EXTERNAL_ENGINE);
    adoptEngine(EXTERNAL_ENGINE, p.ok ? 'external' : null, p.dialect);
    engineSeen = { ok: p.ok, at: Date.now(), note: p.note };
    return p.ok;
  }
  // auto: somebody else's engine first, ours second, nothing third.
  const external = await probeAt(EXTERNAL_ENGINE);
  if (external.ok) {
    if (ENGINE_KIND !== 'external') log('GATEWAY ENGINE FOUND', 'using TORR_URL ' + EXTERNAL_ENGINE, 'api=' + external.dialect);
    adoptEngine(EXTERNAL_ENGINE, 'external', external.dialect);
    engineSeen = { ok: true, at: Date.now(), note: '' };
    return true;
  }
  if (builtinProc && builtinUrl) {
    const mine = await probeAt(builtinUrl);
    if (mine.ok) {
      builtinMisses = 0;
      engineSeen = { ok: true, at: Date.now(), note: '' };
      return true;
    }
    // One missed probe is not evidence of death. The engine answers on the same event loop that is busy
    // fetching pieces, so a probe can time out while the process is healthy and still serving a viewer.
    // Killing it there sends SIGTERM to something that works -- which reads in the log as `exited with 0`,
    // our own signal, and looks exactly like an engine crash to whoever is chasing a playback failure.
    if (++builtinMisses < MISSES_BEFORE_LOST) {
      log('GATEWAY BUILTIN UNANSWERED', builtinUrl, mine.note,
        'miss=' + builtinMisses + '/' + MISSES_BEFORE_LOST, 'process alive, not stopping it');
      engineSeen = { ok: true, at: Date.now(), note: '' };
      return true;
    }
    log('GATEWAY BUILTIN LOST', builtinUrl, mine.note, 'misses=' + builtinMisses);
    builtinMisses = 0;
    killBuiltin();
    builtinProc = null; builtinUrl = '';
  }
  const started = await startBuiltin();
  if (started) {
    const mine = await probeAt(builtinUrl, PROBE_TIMEOUT_MS * 2);
    if (mine.ok) { adoptEngine(builtinUrl, 'builtin', mine.dialect); engineSeen = { ok: true, at: Date.now(), note: '' }; return true; }
    builtinNote = 'the built-in engine answered on ' + builtinUrl + ' but not as an engine: ' + mine.note;
  }
  engineSeen = { ok: false, at: Date.now(), note: 'no engine here — TORR_URL ' + EXTERNAL_ENGINE + ': ' + external.note +
    (builtinNote ? '; ' + builtinNote : '') };
  // Nothing is serving bytes; say so instead of leaving "external" printed beside `reachable:false`.
  adoptEngine(EXTERNAL_ENGINE, null);
  return false;
}

/**
 * Whether the engine is up, resolved *inside* the call.
 *
 * `available()` reads a cache refreshed every 30s, which leaves a hole the size of that interval at
 * every boot: a hub that has just started answers "engine not answering (not checked)" and hands the
 * TV an unplayable magnet even though TorrServer is running two ports away. A caller that is about to
 * offer someone a film can afford the one round trip it takes to know.
 */
async function ready() {
  if (!ENGINE_MODE) return false;
  if (!engineSeen.ok && Date.now() - engineSeen.at > CHECK_TTL_MS) await checkEngine().catch(() => {});
  return engineSeen.ok === true;
}

/**
 * The engine's live peer count for one info hash. /progress asks this every few seconds while a
 * viewer watches, so the screen can show whether the swarm is actually carrying the copy. A dead
 * engine or an idle torrent answers null: an unknown number is not zero.
 */
async function peers(hash) {
  const h = String(hash || '').trim();
  if (!h || !ENGINE_MODE) return null;
  const r = await engineStatus(h, 900);
  if (!r || !r.json) return null;
  const n = Number(r.json.total_peers);
  return Number.isFinite(n) ? n : null;
}

/** Whether the ranking rules may treat torrents as play-ready HTTP. Cheaper, cached, never throws. */
let inFlight = null;
// One probe at a time. Without this, every caller that finds the cache stale starts its own sweep of
// TORR_URL and the built-in engine, and a busy hub asks the same question a dozen times per press.
function ensureCheck() {
  if (!inFlight) inFlight = Promise.resolve().then(() => checkEngine()).finally(() => { inFlight = null; });
  return inFlight;
}
function available() {
  if (!ENGINE_MODE) return false;
  if (Date.now() - engineSeen.at > CHECK_TTL_MS) ensureCheck().catch(() => {});
  // `null` while the first probe is still running is the honest answer: we do not know yet. A caller who
  // cannot wait should say "still checking" rather than "no engine here" — see R19.
  if (engineSeen.at === 0 && inFlight) return null;
  return engineSeen.ok !== false;
}

const timer = setInterval(() => { ensureCheck().catch(() => {}); }, CHECK_TTL_MS);
if (timer.unref) timer.unref();
ensureCheck().catch(() => {}); // warm the answer before the first Play press needs it

module.exports = {
  MODE,
  engineGeneration: () => engineEpoch,
  preparedAt: preparedAtOf,
  forgetCopy,
  engineKind: () => ENGINE_KIND,
  probeAt,
  checking: () => Boolean(inFlight),
  resident,
  status,
  available,
  ready,
  prepare,
  prewarm,
  peers,
  pump,
  resolve,
  gatewayUrl,
  // The stream path for this engine's dialect, so other cores do not hardcode the MatriX-era spelling.
  // A hardcoded `/play/<hash>/<id>` against a current-release TorrServer is an HTTP 404 that reads exactly
  // like a dead copy — "no byte of it arrived" — and buries a torrent that streams fine.
  enginePath: engineStreamPath,
  hashOf,
  pickFile,
  matchesEpisodeFile,
  episodeConnecting,
  checkEngine,
  enginePlayUrl,
  parsePlayUrl,
  peekPrepared,
  holds,
  readBegin,
  readEnd,
  isReading,
  noteCold, clearCold,
  isCold,
  markUnfetchable,
  ENGINE,
  notEnabledError() { return { error: 'gateway not enabled', gateway: status() }; },
};
