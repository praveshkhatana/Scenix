#!/usr/bin/env node
/*
 * scripts/check-seat-swarm-liveness-live.mjs — the peer-blind seat, measured through a real hub.
 *
 * `scripts/check-seat-swarm-liveness.mjs` drives the ranking function in-process. That is fast and it catches
 * arithmetic, but it cannot catch the thing that actually reached a viewer: whether the *answer a client
 * receives* changes. This gate boots a real `node hub/index.js` on a free port, mounts an add-on stating the
 * same nine copies the live household had, and reads `/app/v1/play` the way the TV does.
 *
 * The shape is taken from measurement, not invention. Against the live hub on 2026-11-16, one press of
 * `imdb:tt0111161` for profile 1000 returned:
 *
 *     picked:  1080p · 2.37 GB   peers: null   score 174
 *     passed:  720p  · 849 MB    peers: 100    score  17
 *
 * and the two copies were not interchangeable on the wire: the 100-peer copy delivered a sustained
 * 387 KB/s (about 3.1 Mbps) over a 4 MB range request while the uncounted one managed about 100 KB/s. So the
 * hub ranked a copy nobody had counted above a copy a hundred peers were actively seeding, and the household
 * paid for it in buffering. Two other titles measured empty the same night: `imdb:tt0468569` and
 * `imdb:tt4154796` both answered "no copy of this is ready to stream from the hub yet".
 *
 * The assertions are written in the words of the contract, not the arithmetic:
 *   1. a copy with a proven swarm is seated ahead of one nobody counted,
 *   2. an uncounted copy is never *reported* as having zero peers,
 *   3. the fixture still holds the healthy copy the live hub passed over, so the case stays the real one,
 *   4. `PLAY_DEBUG` shows the copy with the swarm being considered — proof the fixture reached the picker.
 *
 * Item 2 is the one that rots quietly. `seedersOf` and `peersOf` both document that `null` and `0` are
 * different answers ("never 0 for unknown"), and this repo has already shipped the bug where they collapsed.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { bootHub, finish, die, request, pickPort, ROOT } from '../hub/test/_hub.mjs';

const IDENTITY = 'imdb:tt0111161';
const PROFILE = 'gate-adult';

/** The nine copies the live household offered on 2026-11-16, as the add-on stated them. */
const COPIES = [
  { label: '480p · 542 MB', size: 542, peers: null },
  { label: '1080p · 1.6 GB', size: 1600, peers: 89 },
  { label: '720p · 1.49 GB', size: 1490, peers: null },
  { label: '1080p · 2.37 GB', size: 2370, peers: null }, // the copy the live hub picked, 174 points
  { label: '720p · 849 MB', size: 849, peers: 100 }, // the copy a hundred peers were seeding, 17 points
  { label: '1080p · 2.97 GB', size: 2970, peers: 4 },
  { label: '1080p · 2.91 GB', size: 2910, peers: 26 },
  { label: '1080p · 4.2 GB', size: 4200, peers: 41 },
  { label: '2160p · 6.91 GB', size: 6910, peers: 100 },
];

const hex = (n) => n.toString(16).padStart(40, '0');

/**
 * One `streams` row per copy, stated the way the hub actually READS a peer count.
 *
 * Two shape facts were measured here, and getting either wrong makes this gate vacuous — it goes green on a
 * broken hub, which is worse than being red:
 *
 *  1. The row must be a MAGNET. The swarm rungs live in `swarmTierCore`, which opens
 *     `if (!s || s.kind !== 'torrent') return 0;` — an HTTP source has no swarm to be alive or dead and is
 *     deliberately exempt. `isTorrent` (hub/index.js:4022) tests the magnet scheme, so a row carrying a plain
 *     `url` is filed `hoster`/http and its peer count is never consulted.
 *
 *  2. The count must be stated as `👤 N` IN THE TITLE TEXT. `parseStream` (hub/core/addons.js:1478) does not
 *     read a `seeders` field at all — it scrapes the peer count out of the description with
 *     `/👤\s*([\d.,]+)/`. That is how a real Torrentio-shaped add-on states it, and it is the only shape that
 *     reaches `seedersOf`. A JSON `seeders: 4` on the row is silently ignored.
 *
 * Measured proof that both matter: with the nine rows as http URLs and a `seeders` field, the seat order and
 * the picked copy were byte-identical with the ranking fix live and with it reverted to all-zero rungs. With
 * magnets and `👤 N`, the two trees disagree exactly as the contract says (see the header).
 *
 * A row stating no `👤` is how an add-on says "I did not count this"; `👤 0` says "I counted, and nobody is
 * there". The fixture keeps those apart on purpose, because collapsing them is the documented past bug.
 */
function streamRows() {
  return COPIES.map((c, i) => {
    const hash = hex(i + 1);
    // The peer count lives in the description line, where `parseStream` reads it. The uncounted copies state
    // no count at all — not a zero — which is the distinction `peersOf` is written to preserve.
    const peers = c.peers === null ? '' : ` 👤 ${c.peers}`;
    return {
      name: `Scenix.Gate.2026.${c.label.replace(/[^0-9a-zA-Z]+/g, '.')}.mkv`,
      title: `${c.label}\nScenix Gate Fixture${peers}`,
      url: `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(`Scenix.Gate.${i}`)}`,
      infoHash: hash,
      behaviorHints: { filename: `seat-${i}.mkv`, videoSize: c.size * 1024 * 1024 },
    };
  });
}

/** A Stremio-shaped add-on serving the copies above, so the fixture never reaches the internet. */
function startAddon() {
  const manifest = {
    id: 'org.scenix.gate.seatswarm',
    version: '1.0.0',
    name: 'Seat Swarm Gate',
    description: 'States nine copies with and without peer counts, so the seat can be read back.',
    resources: ['stream'],
    types: ['movie'],
    idPrefixes: ['tt'],
    catalogs: [],
  };
  const rows = streamRows();
  const server = http.createServer((req, res) => {
    const url = String(req.url || '');
    if (url.startsWith('/manifest.json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(manifest));
    }
    if (url.startsWith('/stream/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ streams: rows }));
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => new Promise((r) => server.close(r)) }));
  });
}

/**
 * Wait until the fixture engine answers its reachability probe, or until it has clearly died.
 *
 * `GET /` is the route `hub/core/gateway.js` itself uses to decide whether an engine is reachable, so this
 * waits on the exact condition the hub will test, rather than on a fixed sleep that is either wasted or short.
 */
function waitForEngine(port, child, getLog) {
  const deadline = Date.now() + 8000;
  return new Promise((resolve) => {
    const probe = () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return resolve({ ok: false, why: `engine exited (code=${child.exitCode} signal=${child.signalCode})` });
      }
      const req = http.request({ host: '127.0.0.1', port, path: '/', method: 'GET', timeout: 800 }, (res) => {
        res.resume();
        if (res.statusCode === 200) return resolve({ ok: true });
        if (Date.now() > deadline) return resolve({ ok: false, why: `probe answered ${res.statusCode}` });
        setTimeout(probe, 100);
      });
      req.on('error', () => {
        if (Date.now() > deadline) return resolve({ ok: false, why: `probe refused after 8000ms: ${getLog().slice(-200)}` });
        setTimeout(probe, 100);
      });
      req.on('timeout', () => { req.destroy(); setTimeout(probe, 100); });
      req.end();
    };
    probe();
  });
}

/** Pull the seat list the picker actually considered out of the hub's own `PLAY QUEUE` line. */
function seatsFromLog(log, id) {
  const line = (log.split('\n').filter((l) => l.includes('PLAY QUEUE') && l.includes(id)).pop() || '');
  const seats = (line.split('seats: ')[1] || '').split(' | ').filter(Boolean);
  return { line, seats };
}

(async () => {
  const addon = await startAddon();
  const addonsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-seatswarm-addons-'));
  const addonsFile = path.join(addonsDir, 'addons.json');
  fs.writeFileSync(addonsFile, JSON.stringify([{
    id: 'org.scenix.gate.seatswarm',
    name: 'Seat Swarm Gate',
    url: `http://127.0.0.1:${addon.port}/manifest.json`,
    enabled: true,
    priority: 10,
    provenance: { kind: 'manual' },
  }]));
  // The hub's addon host always merges its seed list (defaultAddons(), seeded from
  // DEFAULT_ADDONS_FILE = hub/addons.example.json, which carries cinemeta at
  // v3-cinemeta.strem.io) into whatever ADDONS_FILE names. Point DEFAULT_ADDONS_FILE at an
  // empty list so this fixture hub mounts only its own add-on and never reaches the internet.
  const defaultsFile = path.join(addonsDir, 'defaults.json');
  fs.writeFileSync(defaultsFile, JSON.stringify([]));

  // A torrent only becomes playable through a gateway, and the seat the household receives is only decided
  // on a copy that can actually be served. Without this the route answers 404 "no gateway" and the gate
  // would be asserting on a refusal instead of on the choice, which is the thing that regressed.
  //
  // The port is asked for, not assumed. A fixed 8444 made this gate fail whenever two copies ran at once
  // (measured: both instances red, one engine dead of `EADDRINUSE`, its hub then answering 503 with
  // `connect ECONNREFUSED 127.0.0.1:8444` for every copy) — and a second run is exactly what the shared
  // runner does. `pickPort()` is the harness's own allocator and honours `TEST_PORT` when the runner assigns
  // one, so this gate now coexists with its siblings instead of fighting them for a socket.
  const baseEnginePort = Number(process.env.SEATSWARM_ENGINE_PORT || 0) || await pickPort([Number(process.env.TEST_PORT) || 0]);
  // `pickPort()`'s probe-then-bind is not atomic: two gates running in parallel can both observe a port as
  // free and then race to bind it, and the loser's engine dies of `EADDRINUSE`. Retry with a fresh port each
  // time so a neighbour gate does not red this one.
  let enginePort = baseEnginePort;
  let engine = null;
  let engineReady = null;
  let engineLog = '';
  const maxAttempts = 6;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const attemptLog = [];
    engine = spawn(process.execPath, [
      path.join(ROOT, 'scripts', 'fake-torrent-engine.mjs'),
      '--engine-port', String(enginePort),
      '--file', path.join(ROOT, 'hub', 'media', 'sample.mp4'),
      '--mbps', '60',
      '--seeders', '18',
      // Start the engine already holding all nine copies, so a press meets instant metadata instead of nine
      // cold magnets. The engine's own note on `--hold` is the reason this is a flag and not the default: with
      // no `--hold` it knows nothing about a cold hash until a press adds it, which is right for the gates that
      // test the cold path. Here it is wrong — the walk seats six copies, spends its whole patience asking about
      // metadata that has not arrived, and answers 503 "no byte of it arrived in 1001ms (cold copy, still
      // reading)" in roughly one run in three. That is the measurement budget under a cold fixture, not a fact
      // about the ranking this gate exists to protect, and it made the gate flaky for reasons unrelated to it.
      // Holding the copies removes the timing lottery without touching a single peer count: `--hold` seeds the
      // engine's `added` map, so every answer about a hash keeps the shape the other gates already assert.
      '--hold', COPIES.map((_, i) => hex(i + 1)).join(','),
    ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    engine.stdout.on('data', (b) => { attemptLog.push(b.toString()); engineLog += b.toString(); });
    engine.stderr.on('data', (b) => { attemptLog.push(b.toString()); engineLog += b.toString(); });
    engineReady = await waitForEngine(enginePort, engine, () => attemptLog.join(''));
    if (engineReady.ok) break;
    const bindFail = /EADDRINUSE/.test(attemptLog.join(''));
    if (attempt < maxAttempts && bindFail) {
      try { engine.kill('SIGTERM'); } catch {}
      enginePort = await pickPort([baseEnginePort, enginePort]);
      continue;
    }
    break;
  }
  if (!engineReady.ok) {
    die(new Error(`the fixture torrent engine never came up on 127.0.0.1:${enginePort} (${engineReady && engineReady.why ? engineReady.why : 'unknown'}); ` +
      `the seat cannot be ranked without a gateway.\n--- engine output ---\n${engineLog.slice(-1200)}`));
  }

  let hub = null;
  try {
    hub = await bootHub({
      label: 'seat-swarm-live',
      profiles: [{ id: PROFILE, name: 'Gate Adult', kind: 'adult', age: 40, languages: ['hin', 'eng'], rules: {} }],
      env: {
        ADDONS_FILE: addonsFile,
        ADDON_ALLOW_PRIVATE: '1',
        PLAY_DEBUG: '1',
        GATEWAY: 'http',
        TORR_URL: `http://127.0.0.1:${enginePort}`,
        PROBE_ENABLED: '0',
        PROBE_CACHE_ENABLED: '0',
        DEFAULT_ADDONS_FILE: defaultsFile,
      },
    });

    const answer = await request(hub.base, 'POST', '/app/v1/play', {
      identity: IDENTITY, type: 'movie', profile: PROFILE,
    }, {}, 45000);
    // `request()` in hub/test/_hub.mjs resolves `{ status, headers, text, json }` — there is no `body` field
    // on it. Reading `.body` yielded `undefined` on every run, which fell through to `{}` and made a 200 with a
    // perfectly good copy look like a shrug: the gate was reporting its own typo as the product's answer. The
    // parsed object is `json`; `body` only exists on `fetchRaw()`'s answer, which is the byte-stream helper.
    const body = (answer && answer.json) || {};
    const picked = body.picked || null;
    const { seats } = seatsFromLog(hub.log(), IDENTITY);

    const checks = [];
    const ok = (name, pass, detail) => checks.push({ name, pass, detail });

    ok(
      'the fixture reached the picker: the hub queued copies for this title',
      seats.length > 0,
      seats.length
        ? `${seats.length} seat(s): ${seats.slice(0, 4).join(' | ')}`
        : `no PLAY QUEUE line for ${IDENTITY}; the add-on may not have been mounted`,
    );

    // Which copy the walk would take FIRST, read off the seat list rather than off the answer: the answer can
    // fail over to a later seat for reasons that have nothing to do with ranking (a cold copy, a stalled
    // byte), but the seat order is the ranking's own output and is stable across those retries.
    const seatIndex = (frag) => seats.findIndex((s) => s.includes(frag));
    const liveSeat = seatIndex('720p · 849 MB'); // 100 peers: a proven swarm
    const uncountedSeat = seatIndex('1080p · 2.37 GB'); // states nothing: nobody counted it

    // THE discriminating claim, and the one the reverted tree fails. Cross-band on purpose: the rule's own
    // peer tiebreak (`qual.withinTierCompare`) is silent between different bands, so only the liveness rung can
    // order these two. Measured on the fixed tree the 100-peer copy leads and the uncounted one is cut from the
    // seat list altogether; with `swarmTierCore` flattened to all-zero rungs the uncounted 2.37 GB copy takes
    // seat #1 instead, which is the live regression in one line.
    //
    // An uncounted copy being ABSENT is the stronger pass, not a failure to measure: the cut is the rule
    // refusing to spend a walk on a copy nobody has counted while counted copies are on the shelf. So the claim
    // is "the swarm copy is seated, and the uncounted copy is either cut or behind it".
    ok(
      'a copy with a proven swarm is seated ahead of one nobody counted',
      liveSeat >= 0 && (uncountedSeat < 0 || liveSeat < uncountedSeat),
      uncountedSeat < 0
        ? `100-peer copy at seat #${liveSeat + 1}; the uncounted 2.37 GB copy was cut from all ${seats.length} seats`
        : `100-peer copy at seat #${liveSeat + 1}, uncounted copy at seat #${uncountedSeat + 1}`,
    );

    // Precondition, and the one that keeps this gate from going quietly vacuous. Every assertion below is
    // about peer counts, so the gate must first prove the counts it stated actually reached the ranking. The
    // seat list states each seat's liveness rung as the first number in `addon/tier/fit`: a proven swarm is
    // -2, a counted copy -1, an uncounted one 0. When the fixture's rows were http URLs, or stated `seeders`
    // as a JSON field instead of `👤 N` in the text, every row arrived as unknown (0) and this gate passed on
    // a hub with the ranking fix reverted — the failure mode this check exists to make impossible.
    const tiers = seats.map((s) => Number((s.match(/\/(-?\d+)\//) || [])[1]));
    const seatedLive = tiers.filter((t) => t === -2).length;
    const seatedCounted = tiers.filter((t) => t === -1).length;
    ok(
      'the stated peer counts reached the ranking (not every row filed unknown)',
      seatedLive > 0 || seatedCounted > 0,
      `${seatedLive} proven-swarm seat(s), ${seatedCounted} counted seat(s); rungs=[${tiers.join(',')}]`,
    );

    ok(
      'the play route answers with a copy rather than a shrug',
      Boolean(picked),
      picked ? String(picked.label) : `answer was ${JSON.stringify(body).slice(0, 220)}`,
    );

    if (picked) {
      const chosen = COPIES.find((c) => picked.label && String(picked.label).includes(c.label)) || null;

      ok(
        'the copy handed to the household is one the fixture stated',
        Boolean(chosen),
        chosen ? `${chosen.label}` : `label "${picked.label}" is not in the nine-copy fixture`,
      );

      // The exact live regression: the uncounted 2.37 GB copy must not be the answer. The fixture offers a
      // 100-peer copy of the same film, so handing over the uncounted one is the defect the household paid for
      // in buffering — measured 100 KB/s against 387 KB/s on the wire.
      ok(
        'an uncounted copy is not handed over while a proven swarm was offered',
        !(chosen && chosen.peers === null),
        chosen
          ? `handed ${chosen.label} (peers ${chosen.peers === null ? 'unstated' : chosen.peers}); the fixture also offered a 100-peer 849 MB copy`
          : 'not comparable to the fixture',
      );

      const reported = picked.seeders === undefined ? null : picked.seeders;
      ok(
        'an uncounted copy is not reported as having zero peers',
        !(reported === 0 && chosen && chosen.peers === null),
        `picked.seeders = ${JSON.stringify(reported)}`,
      );
    }

    // Keeps the fixture honest: if the healthy copy vanished the case would stop being the measured one.
    const healthy = COPIES.find((c) => c.peers === 100 && c.size === 849);
    ok(
      'the fixture still holds the 100-peer copy the live hub passed over',
      Boolean(healthy),
      healthy ? `${healthy.label}, ${healthy.peers} peers` : 'the healthy copy is missing from the fixture',
    );

    for (const c of checks) {
      console.log(`  ${c.pass ? 'ok  ' : 'FAIL'}  ${c.name}${c.detail ? ` — ${c.detail}` : ''}`);
    }
    const failed = checks.filter((c) => !c.pass).length;
    if (failed) {
      console.error(`\n${failed} of ${checks.length} checks failed`);
      console.error('--- hub log tail ---');
      console.error(hub.log().split('\n').filter((l) => l.includes('PLAY') || l.includes('ADDON')).slice(-12).join('\n'));
      process.exit(1);
    }
    finish('seat-swarm-liveness-live', `${checks.length}/${checks.length} checks OK`);
  } catch (err) {
    die(err);
  } finally {
    try { if (hub) await hub.close(); } catch {}
    try { await addon.close(); } catch {}
    try { engine.kill('SIGTERM'); } catch {}
    try { fs.rmSync(addonsDir, { recursive: true, force: true }); } catch {}
  }
})();
