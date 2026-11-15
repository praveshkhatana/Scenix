#!/usr/bin/env node
'use strict';
/*
 * engines/builtin/server.js — the HTTP surface a BitTorrent engine has to present to this hub.
 *
 * Why this shape and no other: core/gateway.js already speaks TorrServer MatriX's dialect — it probes
 * `GET /`, fires `POST /torrents {action:'add'}` without waiting, polls `{action:'get'}` until a file list
 * appears, then hands the player `<engine>/play/<hash>/<fileId>`. Implementing that subset exactly is what
 * lets a built-in engine replace the external Go binary with no change to the hub at all. Every route here
 * is written against what that file actually parses (`file_stats[].size` before `.length`, `total_peers` as
 * the health signal, a lowercase 40-hex hash in the play path), not against TorrServer's documentation.
 *
 * `/play/{hash}/{fileId}` is the route three different consumers depend on, which is why Range handling is
 * spelled out rather than delegated: ExoPlayer/media3 refuses a stream whose Content-Range disagrees with
 * its request, the browser in the hub's own web UI issues open-ended ranges for seeks, and
 * core/readahead.js fetches fixed windows ahead of the viewer. So: 206 plus Content-Range plus
 * Accept-Ranges on any satisfiable range, 416 with an unsatisfiable-range Content-Range giving the whole
 * file size, and 200 only when no Range was sent. The DLNA headers are here because the shipped
 * stremio-server answers plain HTTP Range with them and players key off DLNA.ORG_OP=01 to decide whether
 * seeking is allowed at all.
 *
 * The one deliberate departure from TorrServer: `enginefs-prio`. A player that knows a window matters more
 * (a seek it just performed, a preview thumb being pulled) can raise that window's claim on the swarm's
 * bandwidth instead of waiting behind the pieces the engine guessed it wanted. stremio-server's engine
 * takes the same idea as a header from its client; the numbers land in enginefs.js's priority bands.
 *
 * Process contract, for whoever supervises this file: flags are checked and unknown ones fail fast (a typo
 * that silently runs on defaults is a support ticket), `--port 0` binds an ephemeral loopback port, the
 * single line `BUILTIN ENGINE LISTENING http://127.0.0.1:<port>` is printed once the socket is real, and
 * SIGTERM/SIGINT shuts down inside about a second after flushing resume state. Exit codes distinguish a
 * cache directory that cannot be written (3) from one whose volume is already too full (4), because those
 * need different fixes and both look like "the engine would not start" from outside.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const cachedir = require('./cachedir');
const engineMod = require('./enginefs');
const rangeparse = require('./rangeparse');
const util = require('./util');

/** Extension → Content-Type. Players sniff anyway, but a wrong type makes some of them refuse to seek. */
const MIME = {
  '.mkv': 'video/x-matroska', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.avi': 'video/x-msvideo', '.ts': 'video/mp2t', '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg', '.srt': 'application/x-subrip', '.ass': 'text/plain', '.sub': 'text/plain',
  '.jpg': 'image/jpeg', '.png': 'image/png', '.nfo': 'text/plain', '.torrent': 'application/x-bittorrent',
};

// Longest wait for metadata inside a play request. The hub normally resolves the file list before it asks
// for bytes; a viewer who types a magnet into a player directly hits this path instead, and answering 503
// (retry) beats holding the socket open for minutes.
const PLAY_METADATA_WAIT_MS = util.num('ENGINE_PLAY_METADATA_MS', 20000, 1000, 120000);
// A POST body is a link and a couple of flags; anything large is a mistake or an attack, not a request.
const MAX_BODY_BYTES = 64 * 1024;
// How many bytes one read window answers on the wire. Kept at the engine's window so a cold seek answers
// after the first piece group rather than after the whole play-ahead.
const RES_CHUNK_BYTES = engineMod.WINDOW_BYTES;

/**
 * Command line: `--port`, `--cache`, `--bt-port`, `--host`, `--help`. Unknown flags exit non-zero with the
 * usage line: a supervisor that spawned the engine with a typo would otherwise come up on defaults and look
 * healthy while listening on the wrong port.
 */
function parseArgs(argv) {
  const out = {
    port: process.env.ENGINE_PORT !== undefined ? Number(process.env.ENGINE_PORT) : 8090,
    host: process.env.ENGINE_HOST || '127.0.0.1',
    cache: null,
    btPort: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    const next = () => { i++; if (i >= argv.length) throw new Error(a + ' needs a value'); return argv[i]; };
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--port') out.port = Number(next());
    else if (a === '--cache') out.cache = next();
    else if (a === '--host') out.host = next();
    else if (a === '--bt-port') out.btPort = Number(next());
    else throw new Error('unknown argument: ' + a);
  }
  if (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535) throw new Error('--port must be 0-65535');
  if (out.btPort !== null && (!Number.isInteger(out.btPort) || out.btPort < 1 || out.btPort > 65535)) {
    throw new Error('--bt-port must be 1-65535');
  }
  return out;
}

const USAGE = 'usage: node hub/engines/builtin/server.js --port <8090|0> [--cache <dir>] [--host 127.0.0.1] [--bt-port 6881]';

/** Can we actually write here? Anything else is a startup failure, not a runtime surprise mid-play. */
function checkCacheDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write-probe-' + process.pid);
    fs.writeFileSync(probe, 'x');
    fs.unlinkSync(probe);
  } catch (e) {
    return { error: 'cache directory is not writable: ' + dir + ' (' + e.message + ')' };
  }
  if (!cachedir.freeOk(dir)) {
    const free = freeBytes(dir);
    return {
      error: 'volume under ' + dir + ' has ' + Math.round(free / 1048576) + ' MB free, below ENGINE_MIN_FREE_MB='
        + Math.round(cachedir.MIN_FREE_BYTES / 1048576) + ' - free space or lower ENGINE_MIN_FREE_MB',
      short: true,
    };
  }
  return { ok: true };
}


/** Bytes free on the volume holding the cache, for the startup check and its error message. */
function freeBytes(dir) {
  try {
    const st = fs.statfsSync(dir);
    return st.bavail * st.bsize;
  } catch (e) { return Infinity; }
}

/** Yield the event loop while waiting for metadata; the HTTP server must keep serving other requests. */
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    // A cached 404 here would keep a hub believing a copy is unreadable after the engine fixed itself.
    'cache-control': 'no-store',
  });
  res.end(body);
}

/** Read a request body with a hard cap, resolving null when the client hangs up or sends too much. */
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { req.destroy(); return resolve(null); }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

function pickDefaultFile(map) {
  // `/play/<hash>` with no file id: the biggest video-looking file, which is what a player means when it
  // asks for "the movie" out of a multi-file torrent.
  const vids = map.files.filter((f) => /\.(mkv|mp4|m4v|webm|avi|ts|mov|mpeg|mpg)$/i.test(f.path));
  const pool = vids.length ? vids : map.files;
  return pool.reduce((a, b) => (b.size > a.size ? b : a), pool[0]);
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) {
    process.stderr.write(String(e.message) + '\n' + USAGE + '\n');
    process.exitCode = 2;
    return;
  }
  if (args.help) { process.stdout.write(USAGE + '\n'); return; }

  const dir = args.cache || cachedir.CACHE_DIR;
  const check = checkCacheDir(dir);
  if (!check.ok) {
    process.stderr.write('builtin engine: ' + check.error + '\n');
    process.exitCode = check.short ? 4 : 3;
    return;
  }

  const engine = new engineMod.EngineFS({ dir, listenPort: args.btPort || undefined });

  const server = http.createServer((req, res) => { route(engine, req, res).catch((e) => {
    // One broken request must never take the process down: every caller here is a player or the hub's own
    // proxy, and both treat a dropped socket as "the engine crashed".
    util.log('REQUEST FAIL', req.method, req.url, e.message);
    if (!res.headersSent) json(res, 500, { error: e.message }); else res.destroy();
  }); });
  // A player that stops reading must release its window quickly; Node's default four-minute head of bytes
  // would otherwise keep a stalled connection counted as a live reader.
  server.requestTimeout = 0;
  server.headersTimeout = 30000;
  server.keepAliveTimeout = 8000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(args.port, args.host, resolve);
  });
  const port = server.address().port;

  // The supervisor waits for exactly this line; printing it before the socket is real would let a parent
  // connect to a port nothing owns yet.
  process.stdout.write('BUILTIN ENGINE LISTENING http://' + args.host + ':' + port + '\n');

  // The BitTorrent listeners come up *after* the HTTP socket is announced. A supervisor waits a few seconds
  // for the readiness line and treats an engine that exits first as "this machine has no built-in engine";
  // making that wait depend on a UDP bind and five DHT introducers would turn a slow resolver or a taken
  // 6881 into a missing engine. Everything before this line is local and synchronous.
  const bound = await engine.listen();
  util.log('ENGINE UP', 'http=' + args.host + ':' + port, 'bt=' + bound.port, 'dht=' + (bound.dht ? 'on' : 'off'),
    'cache=' + dir, 'maxMB=' + Math.round(cachedir.MAX_BYTES / 1048576));
  if (bound.error) util.log('NOTE', 'inbound peers disabled:', bound.error);

  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    util.log('SHUTTING DOWN', signal);
    // Resume state and the cache file are flushed synchronously inside close(); the sockets are not worth
    // waiting for. Under a second, which is what a restarting supervisor needs to see.
    const timer = setTimeout(() => process.exit(0), 1000);
    try { engine.close(); } catch (e) { /* already out of options */ }
    // `close()` alone waits for every keep-alive socket the hub still holds open, which is exactly when a
    // supervisor restarts us: mid-play, with several proxy connections parked. Closing them turns that into an
    // immediate exit instead of the full backstop second.
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(() => { clearTimeout(timer); process.exit(0); });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

async function route(engine, req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (req.method === 'GET' && (p === '/' || p === '/index.html' || p === '/api/')) {
    // Reachability probe. gateway.js only needs a 200 it can parse, and answers its own health page from
    // these fields, so the version and the engine name are the load-bearing parts.
    return json(res, 200, { status: 'ok', version: engineMod.BUILTIN_VERSION, build: 'builtin', ...engine.status() });
  }
  if (req.method === 'GET' && (p === '/healthz' || p === '/status')) return json(res, 200, engine.status());
  const r = resolveRoute(req.method, p);
  if (!r) return json(res, 404, { error: 'unknown route ' + req.method + ' ' + p });
  if (r.kind === 'torrents') return handleTorrents(engine, req, res, url, r.hash, r.action);
  if (r.kind === 'play') return handlePlay(engine, req, res, r.hash, r.fileId);
  if (req.method === 'GET' && p === '/list') return json(res, 200, engine.list().map((t) => t.record()));
  return json(res, 404, { error: 'unknown route ' + req.method + ' ' + p });
}

/**
 * Which of the two dialects this path belongs to, and with what arguments.
 *
 * TorrServer moved its whole API under `/api/` in the current release and REST-ified it: `POST /api/torrents`
 * with `{link}`, `GET|DELETE /api/torrents/<hash>`, `GET /api/torrents` for the list, and streaming at
 * `/api/stream/<hash>/<fileId>`. The hub fingerprints which form an engine speaks (gateway.js probes
 * `/api/torrents`) and then publishes whichever URL fits — so an engine that answers only the legacy form can
 * be adopted, reported healthy, and 404 on the exact stream URL that adoption handed the player. Measured that
 * way in hub mode: `the engine lists this copy but refuses to stream it (HTTP 404)`. Both forms answer here.
 */
function resolveRoute(method, p) {
  const legacy = p === '/torrents' || p === '/tor';
  const modern = p === '/api/torrents';
  // In the REST form the verb *is* the action: gateway.js adds with `POST /api/torrents {link}` and lists
  // with `GET /api/torrents`, sending no `action` field at all (gateway.js:155 and :177). Answering those
  // with "unsupported action" would adopt fine and then fail the first add.
  if (legacy) return { kind: 'torrents' };
  if (modern) {
    if (method === 'POST') return { kind: 'torrents', action: 'add' };
    if (method === 'GET') return { kind: 'torrents', action: 'list' };
    return null;
  }
  const rest = /^\/api\/torrents\/([a-fA-F0-9]{40})$/.exec(p);
  if (rest) {
    if (method === 'GET') return { kind: 'torrents', action: 'get', hash: rest[1].toLowerCase() };
    if (method === 'DELETE') return { kind: 'torrents', action: 'delete', hash: rest[1].toLowerCase() };
    return null;
  }
  const play = /^\/(?:play|api\/stream)\/([a-fA-F0-9]{40})(?:\/([0-9]+))?/.exec(p);
  if (play && (method === 'GET' || method === 'HEAD')) return { kind: 'play', hash: play[1].toLowerCase(), fileId: play[2] };
  return null;
}

/** POST /torrents with an action in the body; TorrServer also takes some of these as query args. */
async function handleTorrents(engine, req, res, url, pathHash, forcedAction) {
  let body = {};
  if (req.method === 'POST') {
    const raw = await readBody(req);
    if (raw === null) return json(res, 400, { error: 'unreadable request body' });
    try { body = JSON.parse(raw || '{}'); } catch (e) { return json(res, 400, { error: 'body is not JSON' }); }
  } else if (req.method === 'GET') {
    body = { action: url.searchParams.get('action'), link: url.searchParams.get('link'), hash: url.searchParams.get('hash') };
  } else if (req.method === 'DELETE' && forcedAction) {
    body = {};   // the REST dialect puts everything it means in the verb and the path
  } else return json(res, 405, { error: 'method not allowed' });

  const action = String(forcedAction || body.action || (req.method === 'GET' ? 'get' : '')).toLowerCase();
  if (pathHash) body.hash = pathHash;
  if (action === 'add') {
    const link = String(body.link || body.magnet || body.hash || '').trim();
    if (!link) return json(res, 400, { error: 'add needs a link' });
    const r = engine.add(link);
    if (r.error) return json(res, 400, { error: r.error });
    // TorrServer answers `{}` here; the file list comes from `get`, which is what gateway.js polls.
    return json(res, 200, { hash: r.hash, state: r.state, resumed: !!r.resumed });
  }
  if (action === 'get') {
    const t = engine.get(body.hash || url.searchParams.get('hash'));
    if (!t) {
      // Answering 200 with an empty record keeps "we have never heard of this torrent" out of the hub's
      // per-torrent blacklist: it re-adds on the next press instead of refusing from memory for minutes.
      return json(res, 200, { hash: String(body.hash || '').toLowerCase(), stat_string: '', file_stats: [], total_peers: 0 });
    }
    return json(res, 200, t.record());
  }
  if (action === 'list') return json(res, 200, engine.list().map((t) => t.record()));
  if (action === 'delete' || action === 'rem') {
    const removed = engine.remove(body.hash);
    return json(res, removed ? 200 : 404, { removed: removed, hash: String(body.hash || '') });
  }
  return json(res, 400, { error: 'unsupported action "' + action + '" (add/get/list/delete)' });
}

/** GET|HEAD /play/{hash}/{fileId} — Range-correct byte serving for players, the hub proxy and read-ahead. */
async function handlePlay(engine, req, res, hash, fileIdStr) {
  let t = engine.get(hash);
  if (!t) {
    // A player that was handed this URL straight from an addon has no reason to have added the torrent
    // first, so the play request is itself an add. Cheap, and it makes direct playback work.
    const r = engine.add(hash);
    if (r.error) return json(res, 400, { error: r.error });
    t = engine.get(hash);
  }
  if (!t) return json(res, 404, { error: 'torrent not added' });
  t.lastUse = Date.now();
  if (!t.map) {
    const deadline = Date.now() + PLAY_METADATA_WAIT_MS;
    while (!t.map && Date.now() < deadline) {
      if (t.state === 'error') return json(res, 422, { error: t.error });
      await sleep(Math.min(500, Math.max(50, deadline - Date.now())));
    }
  }
  if (!t.map) return json(res, 503, { error: 'metadata still arriving', retryAfterMs: PLAY_METADATA_WAIT_MS });

  const fileId = fileIdStr === undefined
    ? (t.map.files.length ? pickDefaultFile(t.map).id : 0)
    : Number(fileIdStr);
  const f = t.map.fileById.get(fileId);
  if (!f) {
    // In a multi-file torrent id 0 is the folder, and the hub's own comment about TorrServer's
    // "no such file or directory" reply is what this message is worded to satisfy.
    return json(res, 404, { error: 'no such file or directory: file id ' + fileId });
  }

  const size = f.size;
  const range = rangeparse.parseRange(req.headers.range, size);
  if (range.bad) {
    res.writeHead(416, { 'content-range': 'bytes */' + size, 'accept-ranges': 'bytes' });
    return res.end();
  }
  const full = range.ignore;
  const start = full ? 0 : range.start;
  const end = full ? size - 1 : range.end;
  const len = Math.max(0, end - start + 1);
  const prioHeader = req.headers['enginefs-prio'];
  const prio = prioHeader !== undefined ? Number(prioHeader) : undefined;

  const name = String(f.path).split('/').pop();
  const ext = path.extname(name).toLowerCase();
  const headers = {
    'content-type': MIME[ext] || 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    // DLNA interactive-transfer markers, as the shipped engine sends them: a renderer that sees no
    // DLNA.ORG_OP=01 refuses to seek and plays the file from the beginning instead.
    'transfermode.dlna.org': 'Interactive',
    'contentfeatures.dlna.org': 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000',
    'x-torrserver-name': encodeURIComponent(name),
    'x-torrserver-size': String(size),
  };
  if (req.method === 'HEAD') {
    headers['content-length'] = String(full ? size : len);
    if (!full) headers['content-range'] = 'bytes ' + start + '-' + end + '/' + size;
    res.writeHead(200, headers);
    return res.end();
  }
  if (full) headers['content-length'] = String(size);
  else { headers['content-length'] = String(len); headers['content-range'] = 'bytes ' + start + '-' + end + '/' + size; }

  // The window head follows this reader: every chunk we ask for re-points selection, which is why an
  // open-ended `Range: N-` (a seek) starts delivering near N inside the same request.
  const stream = t.select(fileId, start, { windowEndFileOffset: Math.min(size, start + len), prio });
  if (stream) stream.readers++;
  const startedAt = Date.now();
  let sent = 0;
  let aborted = false;
  let headSent = false;
  res.on('close', () => { aborted = true; });
  try {
    for (let off = start; off <= end && !aborted;) {
      const want = Math.min(RES_CHUNK_BYTES, end - off + 1);
      const r = await t.readWindow(fileId, off, want, { prio });
      if (r.error) {
        if (!sent) return json(res, 502, { error: r.error, missingPieces: r.missingPieces, peers: r.peers });
        // Bytes already delivered cannot be un-sent; ending short tells the player to ask again for what
        // is left rather than pretending the file ended here.
        util.log('PLAY SHORT', 'hash=' + hash.slice(0, 12), 'file=' + fileId, 'sent=' + sent, 'of=' + len, r.error);
        break;
      }
      if (!headSent) {
        // First byte of a cold play is the number that decides whether the viewer sees a frame or a
        // spinner, so it is logged in the same words the hub's own proxy line uses.
        headSent = true;
        res.writeHead(full ? 200 : 206, headers);
        util.log('PROXY TTFB', 'hash=' + hash.slice(0, 12), 'file=' + fileId, 'ms=' + (Date.now() - startedAt), 'note=builtin-first-byte');
        if (stream) stream.firstByteMs = Date.now() - startedAt;
      }
      res.write(r.buffer);
      sent += r.length;
      off += r.length;
      if (stream) stream.bytesServed += r.length;
    }
    if (!headSent && !aborted) { res.writeHead(full ? 200 : 206, headers); headSent = true; }
  } finally {
    if (stream) { stream.readers = Math.max(0, stream.readers - 1); stream.lastUse = Date.now(); }
    const secs = Math.max(0.001, (Date.now() - startedAt) / 1000);
    // Reported whether or not the reader finished: a copy that delivered 8 MB in 168 ms and then went idle
    // must be described as exactly that, not as an unqualified throughput figure.
    util.log('PLAY DONE', 'hash=' + hash.slice(0, 12), 'file=' + fileId, 'bytes=' + sent, 'requested=' + len,
      'ms=' + Math.round(Date.now() - startedAt), 'mbps=' + ((sent * 8) / secs / 1e6).toFixed(1),
      aborted ? 'reader disconnected' : 'complete');
    if (!res.writableEnded) res.end();
  }
}

if (require.main === module) main().catch((e) => {
  process.stderr.write('builtin engine failed to start: ' + (e && e.stack ? e.stack : e) + '\n');
  process.exitCode = 1;
});

/** Exported for the offline suite: which form a request takes, decided without a socket. */
module.exports = { resolveRoute, main, parseArgs, USAGE, MIME };
