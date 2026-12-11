#!/usr/bin/env node
'use strict';
/*
 * scripts/fake-torrent-engine.mjs — a torrent engine that is really a local file.
 *
 * Why this exists: the hub's P2P seam (`hub/core/gateway.js`) talks HTTP to an engine, and until now the
 * only way to exercise that seam was a real swarm plus a real TorrServer binary — which makes a playback
 * test depend on peers that are not ours, on a GPL binary we do not ship, and on a network a CI runner may
 * not have. This file replaces the swarm with a local file and speaks the same four routes the hub already
 * speaks to TorrServer (the MatriX-era API): `GET /` as the reachability probe, `POST /torrents` with
 * `{action:'add'}` / `{action:'get'}`, and `GET /play/{hash}/{fileId}` as the seekable byte stream.
 *
 * Because it is ours, it can also do things a real swarm will not do on request: answer metadata late
 * (`--metadata-ms`), serve at a fixed rate no matter how fast the disk is (`--mbps`), refuse to send a
 * single byte (`--silent`), or send a fast burst and then go quiet with the socket still open
 * (`--burst-mb`) — which is how a test proves the hub's cushioning and its honest failure paths instead
 * of hoping a swarm behaves one afternoon. `--burst-mb` exists because that last shape is the one that
 * stalled a real television: a copy whose sample AVERAGED 17.59 Mbps while delivering nothing after the
 * first second.
 *
 * It also carries a second role: `--addon-port` serves a two-title fixture add-on over the Stremio addon
 * protocol, so a whole play decision can be tested with nothing but this process.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const arg = (name, dflt) => {
  const i = process.argv.indexOf('--' + name);
  return i > -1 ? process.argv[i + 1] : dflt;
};
const flag = (name) => process.argv.includes('--' + name);

const ENGINE_PORT = Number(arg('engine-port', arg('port', 8090)));   // `--port` is how the hub's supervisor launches it
const ADDON_PORT = Number(arg('addon-port', 0));
const FILE = path.resolve(arg('file', 'hub/media/sample.mp4'));
const NO_SWARM = process.argv.includes('--no-swarm');   // a swarm that never starts handing pieces over
const METADATA_MS = Number(arg('metadata-ms', 0));      // pretend the swarm is slow to hand over names
const MBPS = Number(arg('mbps', 0));                    // 0 = as fast as the loopback allows
const SILENT = flag('silent');                          // headers answer, bytes never do
// The live shape that stalled a real television: a fast burst, then the swarm goes quiet with the socket
// still open. Measured on the owner's hub, `imdb:tt34890576` served a copy whose sample read
// `mbps=0.0 avg=17.59 windows=[{1075ms,66.8},{1002ms,0},{1000ms,0},{986ms,0}]` — the average said 17.59
// Mbps and the copy delivered nothing at all after the first second. `--silent` cannot express this (it
// never sends a byte), and `--mbps` cannot either (it sustains its rate forever), which is why the hub's
// min-of-valid-windows verdict had no offline fixture. `--burst-mb` writes N MB as fast as loopback
// allows, then holds the socket open and silent for the rest of the press.
const BURST_MB = Number(arg('burst-mb', 0));             // MB to send fast, then go silent
const BURST_HOLD_MS = Number(arg('burst-hold-ms', 30000)); // how long to hold the socket after the burst
const REFUSE_READ = flag('refuse-read');            // names the copy in its listing, then 404s the byte route
const SEEDERS = Number(arg('seeders', 12));
// OPT-IN per hash, EMPTY BY DEFAULT: `--hold <hash>[,<hash>…]` starts the engine already holding those
// torrents, as if an earlier press had added them. Implemented by seeding the engine's own `added` map rather
// than by branching inside statusFor or the list route, so every answer about a held hash has byte-for-byte the
// shape the gates already assert for a torrent that was really added — total_peers, connected_seeders,
// file_stats and the ramping swarm fields keep their current meaning. No `--hold`, no change to any existing
// fixture. Do not fold this into the default path: scripts/check-seat-* and check-gateway-seam depend on the
// engine knowing NOTHING about a cold hash until a press adds it.
const HOLD_SCALE = Number(arg('hold-scale', 1)) || 1;   // file_stats size multiplier for --hold hashes, so a fixture
//  can declare a copy whose videoSize the engine's listing actually matches
const HOLDS = String(arg('hold', '')).split(',').map((h) => h.trim().toLowerCase()).filter((h) => /^[0-9a-f]{20,64}$/.test(h));
const SIZE_MB = Number(arg('size-mb', 24));              // the fake torrent's advertised size

// One file stands in for every torrent anyone asks about, big enough that the hub's own "is this a real
// video file" filter (gateway.pickFile ignores anything under 10 MB) still agrees it is worth playing.
// Nothing here decodes it, so when the repository checkout has no sample media (CI has none, and a 600 KB
// mp4 tracked in git is weight nobody asked for) a deterministic pattern of the same size stands in, and the
// check behaves identically on both machines.
function fixtureFile() {
  const want = Math.max(SIZE_MB, 12) * 1024 * 1024;
  let head;
  try { head = fs.readFileSync(FILE); } catch (e) { head = null; }
  if (!head || !head.length) {
    head = Buffer.allocUnsafe(64 * 1024);
    for (let i = 0; i < head.length; i++) head[i] = (i * 37 + ((i >> 8) * 11)) & 0xff;
  }
  const chunks = [];
  let n = 0;
  while (n < want) { chunks.push(head); n += head.length; }
  return Buffer.concat(chunks, want);
}
let DATA = null;
const data = () => (DATA = DATA || fixtureFile());

const FILES = [
  { id: 0, path: 'Fixture.Film.720p.mkv', size: 0 },   // filled in on first read of `data()`
  { id: 1, path: 'Fixture.Film.480p.mkv', size: 0 },
];
function fileStats(scale = 1) {
  const d = data();
  FILES[0].size = Math.floor(d.length * scale);
  FILES[1].size = Math.floor(d.length * scale / 3);
  return FILES;
}

const added = new Map();   // hash -> when it was added, so metadata can be made to arrive late
for (const h of HOLDS) added.set('magnet:?xt=urn:btih:' + h, Date.now());
const log = (...a) => console.log('[fake-engine]', ...a);

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

/** The byte stream: Range-correct, because every real client of this route seeks with headers. */
function servePlay(req, res, hash, fileId) {
  // `--refuse-read` is a stale engine: it answers the torrent list and the file listing like it still owns
  // the copy, then refuses the route that would hand over bytes. An older TorrServer whose path spelling
  // moved looks exactly like this from the hub's side, and it is the one engine state that used to leave a
  // press answering `warming` for minutes while keep-warm re-opened a dead route every couple of minutes.
  if (REFUSE_READ) {
    return json(res, 404, { error: 'no such torrent in this engine (stale build)' });
  }
  if (SILENT) {
    // Answer the request like a host that is alive but has nothing to send, and then hold the socket.
    res.writeHead(200, { 'content-type': 'video/x-matroska', 'accept-ranges': 'bytes' });
    return;
  }
  const d = data();
  const total = d.length;
  // The burst-then-silent host. Response headers first, then N MB as fast as loopback allows, then the
  // socket stays open and NOTHING else ever arrives. This is the one host shape that makes the hub's
  // min-of-valid-windows verdict visible from outside: average in the tens of Mbps, every later window 0.
  if (BURST_MB > 0) {
    res.writeHead(200, {
      'content-type': 'video/x-matroska',
      'accept-ranges': 'bytes',
      // Deliberately the whole file, exactly as `--silent` does: the host claims there is a film here and
      // then declines to send it, so the hub cannot call the copy short, only silent.
      'content-length': total,
    });
    const want = Math.min(total, Math.round(BURST_MB * 1024 * 1024));
    const step = 64 * 1024;
    let sent = 0;
    const burst = () => {
      if (sent >= want) {
        // The burst is done. Hold the socket open, silent, until the test tears it down. `--silent` holds
        // forever and never sends anything; this holds forever and has already sent something, which is
        // precisely the state that fooled the average-based reading of a copy's health.
        return;
      }
      const take = Math.min(step, want - sent);
      res.write(d.subarray(sent, sent + take));
      sent += take;
      setImmediate(burst);
    };
    const timer = setTimeout(() => { try { res.destroy(); } catch (e) {} }, BURST_HOLD_MS);
    req.on('close', () => { clearTimeout(timer); res.destroy(); });
    burst();
    return;
  }
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0;
  let end = total - 1;
  if (range) {
    if (range[1] === '' && range[2] === '') return json(res, 416, { error: 'bad range' });
    start = range[1] === '' ? Math.max(0, total - Number(range[2])) : Number(range[1]);
    if (range[2] !== '') end = Math.min(total - 1, Number(range[2]));
    if (start > end || start >= total) {
      res.writeHead(416, { 'content-range': `bytes */${total}` });
      return res.end();
    }
    res.writeHead(206, {
      'content-type': 'video/x-matroska',
      'accept-ranges': 'bytes',
      'content-range': `bytes ${start}-${end}/${total}`,
      'content-length': end - start + 1,
    });
  } else {
    res.writeHead(200, {
      'content-type': 'video/x-matroska',
      'accept-ranges': 'bytes',
      'content-length': total,
    });
  }
  // Written in chunks with an optional rate cap: a real swarm is never instantaneous, and the hub's
  // speed rules only get exercised when something can be measured over time.
  // Chunk size follows the requested rate: at 0.3 Mbps a 64 KB chunk means one write every 1.7 s, and a
  // hub sampling for a second then sees no byte at all rather than a slow copy. Small steps make a trickle
  // measurable instead of invisible.
  const chunk = MBPS > 0
    ? Math.min(65536, Math.max(256, Math.floor((MBPS * 1e6) / 8 / 20)))
    : 64 * 1024;
  // bytes*8 over bits-per-second is a number of SECONDS; setTimeout wants milliseconds, and reading
  // it as milliseconds made every --mbps fixture 1000x faster than the label and no slow-link test in this
  // repository ever exercised a slow link.
  const perChunkMs = MBPS > 0 ? ((chunk * 8) / (MBPS * 1e6)) * 1000 : 0;
  let at = start;
  // One write per timer tick when a rate was asked for: on loopback res.write() almost never signals
  // backpressure, so a drain-until-false loop pushes the whole file into the socket buffer in one go and the
  // cap measures 200 Mbps instead of the 0.3 the test asked for.
  const pump = () => {
    if (at > end) return res.end();
    const take = Math.min(chunk, end - at + 1);
    res.write(d.subarray(at, at + take));
    at += take;
    if (at > end) return res.end();
    setTimeout(pump, perChunkMs);
  };
  if (perChunkMs > 0) setTimeout(pump, 0); else pump();
  req.on('close', () => res.destroy());
}

/**
 * The engine stand-in, in either of the two API dialects a real TorrServer speaks.
 *
 * `--dialect matrix` is the action-style API this hub was written against; `--dialect modern` is the REST
 * shape of the current release (`POST /api/torrents {"link":…}`, `GET /api/torrents/<hash>`,
 * `GET /api/stream/<hash>/<fileId>`). Each one answers 404 for the other's routes on purpose: a test that
 * cannot tell the two apart cannot catch a hub that only speaks one of them, which is the difference
 * between "every torrent failed" and "a few torrents were slow" for a buyer who installed today's engine.
 */
function engineServer() {
  const dialect = String(arg('dialect', 'matrix')).toLowerCase();
  const modern = dialect === 'modern';
  // One of the two add-on copies is declared bigger than the fixture file it reads, so the play queue
  // keeps both seats instead of folding two same-named same-size copies into one. Sizes are what the
  // bitrate bar is worked out from, and this block needs two copies to prove that a copy already timed is
  // not timed again while anything else is on the list.
  const scaleFor = (key) => { const k = String(key).toLowerCase();
    if (HOLDS.length && HOLD_SCALE !== 1 && HOLDS.some((h) => k.includes(h))) return HOLD_SCALE;
    return k.includes('1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d') ? 4 : 1; };
  const statusFor = (key) => {
    const at = added.get(key) || added.get([...added.keys()].find((k) => k.includes(key)) || '');
    // Metadata is what the hub waits for. Making it arrive late is how a test distinguishes
    // "the hub retries honestly" from "the hub gave up and blacklisted a good copy".
    if (at === undefined || (METADATA_MS > 0 && Date.now() - at < METADATA_MS)) {
      const ramping = NO_SWARM ? { peers: 0, unchoked: 0, reqOut: 0, pieceIn: 0 }
        : { peers: Math.max(1, SEEDERS), unchoked: 1, reqOut: 40, pieceIn: Math.max(0, Math.floor((Date.now() - (at || Date.now())) / 1000)) };
      return { name: 'resolving', stat_string: 'connecting to peers', total_peers: ramping.peers, torrent_size: 0, file_stats: [], scenix: { swarm: ramping } };
    }
    return {
      name: 'Fixture.Film.720p.mkv',
      stat_string: 'seeding',
      total_peers: SEEDERS,
      scenix: { swarm: { peers: SEEDERS, unchoked: 1, reqOut: 120, pieceIn: 300 } },
      connected_seeders: SEEDERS,
      torrent_size: data().length * scaleFor(key),
      file_stats: fileStats(scaleFor(key)),
    };
  };
  return http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/' && req.method === 'GET') return json(res, 200, { version: 'fake-torrent-engine/' + dialect });
    if (!modern) {
      if (u.pathname === '/torrents' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          let j = {};
          try { j = JSON.parse(body || '{}'); } catch (e) { /* keep {} */ }
          if (j.action === 'add') {
            added.set(String(j.link || ''), Date.now());
            log('add', String(j.link || '').slice(0, 60));
            return json(res, 200, {});
          }
          if (j.action === 'get') return json(res, 200, statusFor(String(j.hash || '')));
          // Only answered when --hold named something, so every existing fixture keeps the 400 it was written
          // against. The hub's holdings read (`gateway.js:211`) asks this route; without it a pre-held hash is
          // invisible to `heldNow`, which is the half of the warmth bonus task-21 needs to stand still.
          if (j.action === 'list' && HOLDS.length) {
            return json(res, 200, { torrents: [...added.keys()].map((link) => {
              const h = hashOf(link);
              return { hash: h, name: link, torrent_size: data().length * scaleFor(h), total_peers: SEEDERS,
                connected_seeders: SEEDERS, stat_string: 'seeding', file_stats: fileStats(scaleFor(h)) };
            }) });
          }
          return json(res, 400, { error: 'unknown action ' + j.action });
        });
        return;
      }
      const play = /^\/play\/([0-9a-fA-F]{20,64})\/(\d+)$/.exec(u.pathname);
      if (play && req.method === 'GET') return servePlay(req, res, play[1], Number(play[2]));
    } else {
      if (u.pathname === '/api/torrents' && req.method === 'GET') {
        return json(res, 200, { torrents: [...added.keys()].map((link) => ({ hash: hashOf(link), name: link })) });
      }
      if (u.pathname === '/api/torrents' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          let j = {};
          try { j = JSON.parse(body || '{}'); } catch (e) { /* keep {} */ }
          // The current release rejects anything that is not `{"link": …}` — an old-style `{action:'add'}`
          // body is a 400 naming the format, exactly as measured against the real binary.
          const link = String(j.link || '');
          if (!link) return json(res, 400, { error: 'unsupported link format: use magnet, hash, torrs:// or .torrent file' });
          added.set(link, Date.now());
          log('add(modern)', link.slice(0, 60));
          return json(res, 200, Object.assign({ hash: hashOf(link), title: 'Fixture.Film.720p.mkv' }, statusFor(link)));
        });
        return;
      }
      const one = /^\/api\/torrents\/([0-9a-fA-F]{20,64})$/.exec(u.pathname);
      if (one && req.method === 'GET') return json(res, 200, statusFor(one[1]));
      if (one && req.method === 'DELETE') { added.delete(one[1]); return json(res, 200, {}); }
      const play = /^\/api\/stream\/([0-9a-fA-F]{20,64})\/(\d+)$/.exec(u.pathname);
      if (play && req.method === 'GET') return servePlay(req, res, play[1], Number(play[2]));
    }
    return json(res, 404, { error: 'fake engine (' + dialect + ') has no ' + u.pathname });
  });
}

/** The info hash carried by a magnet link, or the link itself when it is already a hash. */
function hashOf(link) {
  const m = /btih:([0-9a-fA-F]{20,64})/.exec(String(link || ''));
  return m ? m[1].toLowerCase() : String(link || '');
}

/** A two-title Stremio-protocol add-on, so a hub decision can be tested with no internet at all. */
function addonServer() {
  const meta = {
    tt0000001: { id: 'tt0000001', type: 'movie', name: 'Fixture Film', year: '2026',
      genres: ['drama'], poster: '', background: '', overview: 'A film made of bytes.',
      imdbRating: '7.7', runtime: '95 min' },
    tt0000002: { id: 'tt0000002', type: 'movie', name: 'Fixture Two', year: '2025',
      genres: ['comedy'], poster: '', background: '', overview: 'The second one.',
      imdbRating: '6.1', runtime: '88 min' },
    // Two titles whose only copy the engine takes a while to name. The point is not slowness for its own
    // sake: it prices the difference between "the viewer opened the title page, then pressed Play" and
    // "the viewer pressed Play on something nobody had looked at", which is the whole felt-buffering claim.
    tt0000004: { id: 'tt0000004', type: 'movie', name: 'Fixture Warmed', year: '2026',
      genres: ['drama'], poster: '', background: '', overview: 'Opened before pressing.',
      imdbRating: '7.0', runtime: '90 min' },
    tt0000005: { id: 'tt0000005', type: 'movie', name: 'Fixture Cold', year: '2026',
      genres: ['drama'], poster: '', background: '', overview: 'Never looked at.',
      imdbRating: '7.0', runtime: '90 min' },
    // A short runtime over the same bytes is a copy that asks for more than the pipe: 24 MB in
    // one minute needs ~3.2 Mbps, so an engine throttled to 0.4 can never clear its own bar. That is the
    // situation where re-timing every seat on every press is pure latency for the viewer.
    tt0000006: { id: 'tt0000006', type: 'movie', name: 'Fixture Slow Bar', year: '2026',
      genres: ['drama'], poster: '', background: '', overview: 'Needs more than this engine carries.',
      imdbRating: '7.0', runtime: '1 min' },
  };
  // Distinct info hashes per title, so warming one title cannot accidentally warm the other.
  const COPY_HASH = {
    tt0000004: '3d4e5f60718293a4b5c6d7e8f90123453d4e5f60',
    tt0000005: '4e5f60718293a4b5c6d7e8f90123456f4e5f6071',
    tt0000006: '5f60718293a4b5c6d7e8f901234567895f607182',
  };
  const streamFor = (id, opt) => ({
    // The configured path is the add-on's own settings, so the fixture can answer differently depending on
    // them: no options and `only720p=1` give one copy, `two=1` gives two. That is what makes "did my option
    // do anything" testable rather than something a user finds out by watching an empty shelf.
    streams: [{
      infoHash: COPY_HASH[id] || '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c',
      fileIdx: 0,
      title: 'Fixture 720p · 24 GB swarm',
      name: '720p · 24 MB',
      behaviorHints: { notWebReady: false, bingeGroup: 'fixture-720p' },
      videoSize: String(data().length),
    }, ...(opt && /^two=/.test(opt) ? [{
      infoHash: '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d',
      fileIdx: 0,
      title: 'Fixture 1080p 👤 3340 💾 4.6 GB',
      // A different declared size on purpose: two copies of exactly the same byte count collapse into
      // one seat in the play queue, and this block needs two seats to show that a measured seat is not
      // re-measured while anything else is on the list.
      name: '1080p · 96 MB',
      behaviorHints: { notWebReady: false, bingeGroup: 'fixture-1080p' },
      videoSize: String(data().length * 4),
    }] : [])].map((s) => (id === 'tt0000002' ? { ...s, quality: '720p' } : s)),
  });
  return http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    // An add-on's options live in the path of its own address, so the fixture answers a manifest at
    // `/manifest.json` and at `/<options>/manifest.json`, and refuses one path that does not exist —
    // which is exactly the two outcomes a configure form has to distinguish.
    const cfg = /^\/(?:([^/]+)\/)?manifest\.json$/.exec(u.pathname);
    if (cfg) {
      const opt = cfg[1] || '';
      if (/broken/i.test(opt)) return json(res, 404, { error: 'no such configuration' });
      return json(res, 200, {
        id: 'community.fixture', types: ['movie', 'series'],
        resources: ['catalog', 'meta', 'stream'], name: 'Fixture add-on', version: '1.0.0',
        behaviorHints: { configurable: true },
        catalogs: [
          { type: 'movie', id: 'top' },
          { type: 'addon', id: 'top', name: 'Community add-ons', extra: [{ name: 'search', isRequired: false }] },
        ],
      });
    }
    if (/^\/(?:([^/]+)\/)?catalog\/addon\//.test(u.pathname)) {
      return json(res, 200, {
        metas: [{
          id: 'community.neighbor', type: 'addon', name: 'Discovered Neighbor', version: '2.1.0',
          description: 'A source listed by an installed source, not by this repository.',
          types: ['movie', 'series'],
          url: 'http://127.0.0.1:' + ADDON_PORT + '/configured/manifest.json',
        }, {
          id: 'community.fixture', type: 'addon', name: 'Fixture add-on', version: '1.0.0',
          description: 'Already installed here, so discovery must not offer it twice.',
          types: ['movie'],
          url: 'http://127.0.0.1:' + ADDON_PORT + '/manifest.json',
        }],
      });
    }
    // Catalogs come in both spellings the protocol allows — `/catalog/movie/top.json` and
    // `/catalog/movie/top/default.json` — and answering only one is how a hub ends up marking a healthy
    // fixture host as down and reporting "no playable source" for a title it can serve.
    const m = /^\/(?:([^/]+)\/)?(stream|meta|catalog)\/([a-z]+)\/([^/]+?)(?:\/([^/]+?))?\.json$/.exec(u.pathname);
    if (!m) return json(res, 404, { error: 'no such route' });
    const [, opt, resource, type, idRaw] = m;
    const id = decodeURIComponent(idRaw);
    if (resource === 'stream') return json(res, 200, streamFor(id, opt));
    if (resource === 'meta') {
      const meta = meta_for(id, type);
      return meta ? json(res, 200, { meta }) : json(res, 404, {});
    }
    return json(res, 200, { metas: Object.values(metaForType(type)) });
  });
}

const metaForType = (type) => Object.fromEntries(
  Object.entries({ tt0000001: 'movie', tt0000002: 'movie' })
    .filter(([, t]) => t === type)
    .map(([id]) => [id, meta_for(id, type)]),
);

function meta_for(id, type) {
  const m = { tt0000001: { name: 'Fixture Film', year: '2026', imdbRating: '7.7', runtime: '95 min',
    genres: ['drama'], overview: 'A film made of bytes.' },
  tt0000002: { name: 'Fixture Two', year: '2025', imdbRating: '6.1', runtime: '88 min',
    genres: ['comedy'], overview: 'The second one.' },
  // Kept out of the catalog on purpose: these two exist so a test can warm one title and leave the other
  // untouched, and a shelf that grew by two rows would change what other gates count.
  tt0000004: { name: 'Fixture Warmed', year: '2026', imdbRating: '7.0', runtime: '90 min',
    genres: ['drama'], overview: 'Opened before pressing.' },
  tt0000005: { name: 'Fixture Cold', year: '2026', imdbRating: '7.0', runtime: '90 min',
    genres: ['drama'], overview: 'Never looked at.' },
  tt0000006: { name: 'Fixture Slow Bar', year: '2026', imdbRating: '7.0', runtime: '1 min',
    genres: ['drama'], overview: 'Needs more than this engine carries.' } }[id];
  if (!m) return null;
  return { id, type: type || 'movie', ...m, poster: '', background: '' };
}

// The repository ships no media (hub/media/ is gitignored), and fixtureFile() above already stands in with
// a deterministic pattern of the requested size when the file is absent — exiting here made every checkout
// without local media fail before that fallback could run. Warn once and let the pattern stand in instead.
if (!fs.existsSync(FILE)) {
  console.error('fake engine: fixture media not found at ' + FILE + ' — standing in with the deterministic pattern');
}

// `--engine-port 0` means "bind a free loopback port and tell whoever launched me which one". That is the
// contract hub/core/gateway.js uses when GATEWAY=auto starts this repo's own engine, so the fixture can be
// swapped in as the built-in engine and the supervisor — spawn, readiness line, adopt, restart — gets tested
// in CI without a swarm or a GPL binary.
const engineSrv = engineServer();
engineSrv.listen(ENGINE_PORT, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + engineSrv.address().port;
  if (ENGINE_PORT === 0) console.log('BUILTIN ENGINE LISTENING ' + url);
  log('engine on ' + url);
});
if (ADDON_PORT) addonServer().listen(ADDON_PORT, '127.0.0.1', () => log('addon on http://127.0.0.1:' + ADDON_PORT));
process.on('SIGTERM', () => process.exit(0));
