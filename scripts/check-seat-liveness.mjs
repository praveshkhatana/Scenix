#!/usr/bin/env node
/*
 * Why this file exists.
 *
 * A Play press seats six copies and tries them in order. Which six, and in which order, used to be decided
 * almost entirely by what a copy looks like — resolution, then size — while the number that decides whether a
 * torrent can play at all, its peer count, was only ever read as `=== 0`. Measured on `imdb:tt7526136` with a
 * live torrentio shelf (218 copies): the six seats went to the best quality/size pairs, the engine reported
 * `Torrent added, 0 files, peers=0` for every copy it tried, the walk gave up after two of those with four
 * copies untried, and a release of the same film stating **3,340 seeders** sat inside the very same answer,
 * never asked. The viewer got a permanent "still being prepared" on a title that plays in four seconds.
 *
 * What is asserted here, one line per defect:
 *   - a copy whose swarm is known alive takes a front seat ahead of a better-looking dead one, and the press
 *     reaches it without first burning seconds on the dead ones;
 *   - seating changed, the ladder the viewer sees did not: alternatives stay in language→quality→size order;
 *   - when the shelf states no peer count at all, the hub asks its own engine what it already holds
 *     (`gateway.resident()`), confirms the list's zero with the per-hash status route, and seats that copy —
 *     the list row reporting `peers=0` for a hash whose status says otherwise is measured behaviour, so the
 *     confirmation is part of the contract, not an optimisation;
 *   - the answer states the peer number the press actually knows, so a streaming copy is never labelled 0;
 *   - when nothing is alive, the walk still bails honestly (503/404 with a reason) instead of spending the
 *     whole budget asking a deaf engine four times.
 *
 * Runs offline in about twenty seconds: one hub on an ephemeral port over a temp DATA_DIR, a fixture add-on
 * and a fixture engine on loopback. The engine answers the old action-style API and lies about peers in its
 * list route on purpose, which is exactly the shape that fooled the ranking.
 *
 * Run: node scripts/check-seat-liveness.mjs      (exit non-zero on any regression)
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SAMPLE = path.join(ROOT, 'hub', 'media', 'sample.mp4');
const BYTES = fs.existsSync(SAMPLE) ? fs.readFileSync(SAMPLE) : Buffer.alloc(1 << 20, 7);
// The engine only calls a file "read" once it is over 10 MB (pickFile's floor), so the fixture reports a
// plausible media size while serving the sample bytes it actually has.
const FILE_SIZE = Math.max(BYTES.length, 20 * 1024 * 1024);

// Three copies of one film per shelf. The hash suffix carries the intent so a failure names itself:
// `a1`-style rows are dead in the engine, `a9`-style rows are alive.
const SHELVES = {
  // Torrentio states a peer count on every row; here it states one the ranking used to ignore.
  tt0000021: [
    { infoHash: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa0001', name: '1080p', videoSize: 2000000000, people: '👤 2' },
    { infoHash: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa0002', name: '720p', videoSize: 900000000, people: '👤 3' },
    { infoHash: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa0009', name: '480p', videoSize: 500000000, people: '👤 3340' },
  ],
  // A shelf that states no peer counts at all: only the engine can say which of these is warm.
  tt0000022: [
    { infoHash: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb0001', name: '1080p', videoSize: 2000000000 },
    { infoHash: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb0002', name: '720p', videoSize: 900000000 },
    { infoHash: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb0009', name: '480p', videoSize: 500000000 },
  ],
  // A pipe nobody has measured yet, two copies of one film, the shelf saying the same thing about both.
  // Only the size of the claim on the link can order these; quality alone seated the 4.3 GB copy first.
  tt0000024: [
    { infoHash: 'dddd4444dddd4444dddd4444dddd4444dddd0009', name: '2160p', videoSize: 4300000000, people: '👤 900' },
    { infoHash: 'dddd4444dddd4444dddd4444dddd4444dddd0008', name: '1080p', videoSize: 900000000, people: '👤 900' },
  ],
  // Nothing alive: the walk must still stop and say so.
  tt0000023: [
    { infoHash: 'cccc3333cccc3333cccc3333cccc3333cccc0001', name: '1080p', videoSize: 2000000000, people: '👤 1' },
    { infoHash: 'cccc3333cccc3333cccc3333cccc3333cccc0002', name: '720p', videoSize: 900000000, people: '👤 2' },
    { infoHash: 'cccc3333cccc3333cccc3333cccc3333cccc0003', name: '480p', videoSize: 500000000, people: '👤 1' },
  ],
};

// The live swarms. `alive` hashes get metadata and peers; every other hash stays at "0 files, peers=0".
const LIVE = new Set([
  'aaaa1111aaaa1111aaaa1111aaaa1111aaaa0009', // stated by the shelf as 3,340 seeders
  'bbbb2222bbbb2222bbbb2222bbbb2222bbbb0009', // stated nowhere: only the engine knows it is warm
  'dddd4444dddd4444dddd4444dddd4444dddd0009',
  'dddd4444dddd4444dddd4444dddd4444dddd0008',
]);
const ENGINE_HELD = new Set(['bbbb2222bbbb2222bbbb2222bbbb2222bbbb0009']);

const results = [];
const children = [];
let hub = null;

function record(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
}

/** A Stremio-protocol shelf whose rows state quality, size and (sometimes) a peer count. */
function startFixtureAddon() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = String(req.url || '');
      if (url === '/' || url.startsWith('/manifest.json')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          id: 'community.fixture', name: 'Fixture', version: '1.0.0', resources: ['stream', 'meta'],
          types: ['movie'], idPrefixes: ['imdb'],
        }));
      }
      if (url.includes('/stream/')) {
        const id = ((url.match(/\/stream\/[^/]+\/([^/.]+)/) || [])[1] || '').replace(/^imdb:/, '');
        const rows = SHELVES[id] || [];
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          streams: rows.map((c) => ({
            infoHash: c.infoHash,
            fileIdx: 0,
            name: c.name,
            title: `${c.infoHash.slice(0, 8)} ${c.name} ${c.videoSize / 1e9} GB ${c.people || ''}`.trim(),
            videoSize: c.videoSize,
            behaviorHints: { bingeGroup: 'fixture-' + c.name },
          })),
        }));
      }
      if (url.includes('/meta/')) {
        const id = ((url.match(/\/meta\/[^/]+\/([^/.]+)/) || [])[1] || '').replace(/^imdb:/, '');
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          meta: { id: 'imdb:' + id, type: 'movie', name: 'Fixture Film ' + id, year: '2026', runtime: '95 min' },
        }));
      }
      res.writeHead(404).end('{}');
    });
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    children.push(() => server.close());
  });
}

/**
 * The old action-style engine API. Two behaviours matter and both are measured from a real TorrServer:
 * a torrent it has never heard of answers `0 files, peers=0` forever, and the list route reports
 * `peers=0` for torrents whose per-hash status answers with hundreds of them.
 */
function startFixtureEngine() {
  const added = new Map();
  // An engine is asked about a torrent by whichever name the caller has — magnet, link, or bare hash — and
  // answers by hash. Match on containment so the fixture is not accidentally stricter than the real thing.
  const liveKeyOf = (key) => {
    const k = String(key || '').toLowerCase();
    return [...LIVE].find((h) => k.includes(h)) || null;
  };
  const statusFor = (hash) => {
    if (liveKeyOf(hash)) {
      return {
        name: 'Fixture.Film.480p.mkv', stat_string: 'seeding',
        total_peers: 3340, connected_seeders: 3340,
        torrent_size: FILE_SIZE, file_stats: [{ id: 0, path: 'Fixture.Film.480p.mkv', size: FILE_SIZE }],
      };
    }
    return { name: 'resolving', stat_string: 'connecting to peers', total_peers: 0, torrent_size: 0, file_stats: [] };
  };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (process.env.SEAT_ENGINE_VERBOSE) console.log('ENGINE', req.method, u.pathname);
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (u.pathname === '/' && req.method === 'GET') return json(200, { version: 'fixture-engine/1' });
    if (u.pathname === '/torrents' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let j = {};
        try { j = JSON.parse(body || '{}'); } catch (e) { /* keep {} */ }
        if (process.env.SEAT_ENGINE_VERBOSE) console.log('  ACTION', j.action, String(j.hash || j.link || '').slice(0, 60));
        if (j.action === 'add') { added.set(String(j.link || ''), Date.now()); return json(200, {}); }
        if (j.action === 'get') return json(200, statusFor(String(j.hash || '').toLowerCase()));
        if (j.action === 'list') {
          // The list lies about peers on purpose: the live-but-held hash reports none here and 3,340 in
          // its per-hash status, which is what a real engine does to a torrent it has idled out.
          const torrents = [...ENGINE_HELD].map((hash) => ({
            hash, name: 'Fixture.Film.480p.mkv', torrent_size: FILE_SIZE, total_peers: 0, file_stats: [],
          }));
          return json(200, { torrents });
        }
        return json(400, { error: 'unknown action ' + j.action });
      });
      return;
    }
    const play = /^\/play\/([0-9a-f]{40})\/(\d+)$/.exec(u.pathname);
    if (play && req.method === 'GET') {
      if (!liveKeyOf(play[1])) { res.writeHead(200, { 'content-length': 0 }).end(); return; }
      res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': `bytes 0-${BYTES.length - 1}/${BYTES.length}` });
      return res.end(BYTES);
    }
    return json(404, { error: 'fixture engine has no ' + u.pathname });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    children.push(() => server.close());
  });
}

function startHub(addonUrl, engineUrl) {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-seat-'));
    // An empty profile object resolves to whichever household the store lists first, so the seat order this gate
    // pins was partly a property of the seed. Name the household instead.
    fs.writeFileSync(path.join(dir, 'profiles.json'), JSON.stringify(
      [{ id: 'gate-seat-adult', name: 'Gate Seat', kind: 'adult', age: 18, languages: [] }], null, 2));
    fs.writeFileSync(path.join(dir, 'addons.json'), JSON.stringify(
      [{ id: 'community.fixture', name: 'Fixture add-on', url: addonUrl, enabled: true, priority: 10, provenance: { kind: 'manual' } }]));
    // SEAT_HUB_PORT so two CI jobs can run this gate at the same time instead of one dying on EADDRINUSE.
    const PORT = Number(process.env.SEAT_HUB_PORT || 8431);
    const child = spawn(process.execPath, [path.join(ROOT, 'hub', 'index.js')], {
      cwd: path.join(ROOT, 'hub'),
      env: {
        ...process.env, LOG_REQUESTS: '', PLAY_DEBUG: '1', ADDON_ALLOW_PRIVATE: '1',
        PORT: String(PORT), DATA_DIR: dir, PROFILES_SEED_FILE: path.join(dir, 'profiles.json'), GATEWAY: 'http', TORR_URL: engineUrl,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout.on('data', (b) => { log += b.toString(); });
    child.stderr.on('data', (b) => { log += b.toString(); });
    hub = { child, getLog: () => log };
    const deadline = Date.now() + 20000;
    const poll = () => {
      fetch(`http://127.0.0.1:${PORT}/healthz`).then((r) => (r.ok ? resolve(PORT) : setTimeout(poll, 200))).catch(() => {
        if (Date.now() > deadline) reject(new Error('hub did not come up on ' + PORT + '\n' + log));
        else setTimeout(poll, 200);
      });
    };
    poll();
    children.push(() => child.kill('SIGTERM'));
  });
}

async function press(port, identity) {
  const at = Date.now();
  const res = await fetch(`http://127.0.0.1:${port}/app/v1/play`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identity: 'imdb:' + identity, type: 'movie', profile: 'gate-seat-adult' }),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, ms: Date.now() - at, mark: Date.now() };
}

function logSince(text, from) {
  return text.split('\n').filter((l) => l.includes(from)).join('\n');
}

async function main() {
  const addonPort = await startFixtureAddon();
  const enginePort = await startFixtureEngine();
  const engineUrl = `http://127.0.0.1:${enginePort}`;
  const port = await startHub(`http://127.0.0.1:${addonPort}/manifest.json`, engineUrl);
  const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json()).catch(() => ({}));
  record('the hub adopted the fixture engine before any press',
    String((health.gateway || {}).engine || '') === engineUrl,
    `api=${(health.gateway || {}).api} engine=${(health.gateway || {}).engine}`);

  // ---- Nobody has measured this pipe yet (first press of a session). ----
  const blind = await press(port, 'tt0000024');
  const queueLine = (title) => (hub.getLog().split('\n').filter((l) => l.includes('PLAY QUEUE') && l.includes(title)).pop() || '');
  const blindLine = queueLine('tt0000024');
  // An unmeasured link seats by the ranking alone. Both directions of this were measured: seating the
  // smallest claim first rescued a 0.7 Mbps press and ruined a healthy one (480p handed over on a fast
  // line), so the guess lost - what carries the thin case now is the byte deadline in core/StallBudget.kt.
  record('an unmeasured pipe leaves the seat order to the ranking instead of guessing at capacity',
    !/(^|\/)-?\d+\.\d+:/.test(blindLine) && /link=unknown fits-under=\?/.test(blindLine),
    // Neither row carries a bitrate number: nothing demoted a copy for a link nobody had measured.
    (blindLine.replace(/^.*seats: /, '').match(/[^|]+\|?/) || [''])[0].trim().slice(0, 90));
  record('and says out loud that it is seating without a measurement',
    /link=unknown/.test(blindLine),
    blindLine.slice(-90));

  // ---- The shelf states peers: the alive copy must be seated first. ----
  const live = await press(port, 'tt0000021');
  const chosenHash = String((live.json.torrent || {}).hash || '');
  record('a copy the shelf says is alive takes the seat, not the best-looking dead one',
    live.status === 200 && chosenHash === SHELVES.tt0000021[2].infoHash,
    `${live.status} mode=${live.json.mode} hash=${chosenHash.slice(0, 8)} in ${live.ms}ms ` +
    `(tried: ${(live.json.tried || []).join(' | ').slice(0, 160)})`);
  record('the seating states its link instead of guessing one when nothing judgeable was read',
    /link=unknown fits-under=\?/.test(queueLine('tt0000021'))
      || /link=\d/.test(queueLine('tt0000021')),
    queueLine('tt0000021').slice(-60));
  record('the first copy the walk asked its engine about was the live one',
    /480p/.test(String((live.json.tried || [])[0] || '')),
    `first asked: ${String((live.json.tried || [])[0] || '(nothing)').slice(0, 90)}`);
  record('no dead copy holds a seat ahead of the live one',
    /seats: [^|]*480p/.test(queueLine('tt0000021')),
    queueLine('tt0000021').replace(/^.*seats: /, '').slice(0, 170));
  record('the walk never went cold on this title at all',
    !/PLAY COLD ENGINE imdb:tt0000021/.test(hub.getLog()), 'no "stopping the walk with N copies untried" line');
  record('the answer states peers for the copy that is streaming',
    Number((live.json.torrent || {}).seeders) >= 25,
    `seeders=${(live.json.torrent || {}).seeders}`);
  const alts = (live.json.alternatives || []).map((a) => String(a.label || a.name || ''));
  record('seating changed; the ladder the viewer sees did not',
    alts.length >= 2 && /1080/i.test(alts[0]) && /720/i.test(alts[1]),
    alts.slice(0, 3).join(' , '));

  // ---- The shelf states nothing: the engine has to be asked. ----
  const held = await press(port, 'tt0000022');
  const heldHash = String((held.json.torrent || {}).hash || '');
  const heldLog = logSince(hub.getLog(), 'PLAY ENGINE HELD');
  record('the hub asked its engine what it already holds',
    /shelf=3/.test(heldLog) && /engine=1/.test(heldLog) && /usable=1/.test(heldLog),
    heldLog.split('\n').slice(-1)[0] || 'no PLAY ENGINE HELD line');
  record('an engine-held copy wins when every shelf row states no peers',
    held.status === 200 && heldHash === SHELVES.tt0000022[2].infoHash,
    `${held.status} mode=${held.json.mode} hash=${heldHash.slice(0, 8)} in ${held.ms}ms`);
  record('the list route lying about peers is caught by the per-hash status',
    Number((held.json.torrent || {}).seeders) >= 25,
    `seeders=${(held.json.torrent || {}).seeders} (list row said 0)`);

  // ---- Nothing alive: an honest stop, not an endless ask. ----
  const dead = await press(port, 'tt0000023');
  record('a title with no live copy still stops honestly',
    (dead.status === 503 || dead.status === 404) && (dead.json.error || dead.json.detail),
    `${dead.status} in ${dead.ms}ms code=${dead.json.code || '-'} error=${String(dead.json.error || dead.json.detail || '').slice(0, 60)}`);
  record('and says which copies it gave up on',
    Array.isArray(dead.json.tried) && dead.json.tried.length >= 1,
    `${((dead.json.tried || []).length)} tried: ${((dead.json.tried || []).join(' | ')).slice(0, 200)}`);
  record('the cold-engine stop still fires when nothing is alive',
    /PLAY COLD ENGINE imdb:tt0000023/.test(hub.getLog()),
    (hub.getLog().split('\n').filter((l) => l.includes('PLAY COLD ENGINE imdb:tt0000023')).pop() || 'no line').slice(0, 170));
  record('but a copy is never promoted that the engine and shelf both call dead',
    !/PLAY WALK RESEATED imdb:tt0000023/.test(hub.getLog()),
    (hub.getLog().split('\n').filter((l) => l.includes('PLAY WALK RESEATED imdb:tt0000023')).pop() || 'no promotion: correct').slice(0, 170));

  if (process.env.SEAT_VERBOSE) console.log('--- hub log ---\n' + hub.getLog() + '\n');
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} seat-liveness checks passed`);
  for (const f of failed) console.log('FAILED: ' + f.name + (f.detail ? ' — ' + f.detail : ''));
  process.exitCode = failed.length ? 1 : 0;
}

main().then(() => {
  for (const stop of children) { try { stop(); } catch (e) { /* already gone */ } }
}).catch((e) => {
  console.log('FAIL harness ran — ' + (e && e.stack ? e.stack : e));
  for (const stop of children) { try { stop(); } catch (e2) { /* already gone */ } }
  process.exitCode = 1;
});
