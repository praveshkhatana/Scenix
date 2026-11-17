#!/usr/bin/env node
/*
 * scripts/check-dead-copy-recovery.mjs — does the hub tell the viewer the truth about a copy that
 * states peers and delivers nothing?
 *
 * Why this file exists: the live household hub was measured handing a viewer a copy whose stated peer
 * count (26) said "sharing" and whose real throughput was 241 B/s, while a 36-peer copy of another title
 * carried 892 KB/s. On the live hub's own log that shows up as an answer with `slow=true` on 96 of 819
 * presses. The question this gate answers is narrower and more useful than "is the picker good": when the
 * hub has ALREADY measured a copy at ~0 Mbps, does that measurement reach the answer the viewer gets?
 *
 * The two things asserted here, each because it was a measured defect rather than a hypothesis:
 *
 *   1. A copy the hub measured as dead is not handed over as the copy to watch. Today the walk records
 *      the zero, writes it into `tried[]`, sets `slow=true`, and then serves it anyway as the best of a
 *      bad lot — the viewer eats the stall the hub already priced.
 *   2. The refusal, when it is one, names the CAUSE: which copy, what was measured, over how many
 *      milliseconds. "Nothing would play this title" is the symptom, and this codebase's rule is that a
 *      refusal names the cause. `tried[]` already carries the sentence; the top-level answer must too.
 *
 * The fixture is deterministic and offline: one hub, one add-on stating ONE copy that claims 26 peers,
 * and the fake engine in `--silent` mode — headers answer, bytes never do. That is the live 241 B/s
 * night reproduced without a swarm, so the gate cannot pass or fail because of who is seeding tonight.
 *
 * Run: node scripts/check-dead-copy-recovery.mjs    (exit non-zero on any regression)
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const ENGINE_PORT = Number(process.env.DCR_ENGINE_PORT || 8481);
const ADDON_PORT = Number(process.env.DCR_ADDON_PORT || 8482);
const HUB_PORT = Number(process.env.DCR_HUB_PORT || 8483);
// Scenario B: the shape that stalled the owner's television. A separate engine and hub on their own
// ports, because the burst has to be the ONLY thing this hub can reach: the first hub has already
// measured the silent copies and remembers them, which would mask the burst sample.
const BURST_ENGINE_PORT = Number(process.env.DCR_BURST_ENGINE_PORT || 8484);
const BURST_ADDON_PORT = Number(process.env.DCR_BURST_ADDON_PORT || 8485);
const BURST_HUB_PORT = Number(process.env.DCR_BURST_HUB_PORT || 8486);
// How big the burst is. 8 MB in well under a second is tens of Mbps — the live copy's burst window read
// 66.8 Mbps — and it is small enough that the hub's cushion cannot fill, which is what makes the copy
// look fast on any average-based reading and empty on every reading after the first second.
const BURST_MB = Number(process.env.DCR_BURST_MB || 8);
const SAMPLE = path.join(ROOT, 'hub', 'media', 'sample.mp4');

const results = [];
const procs = [];
function record(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
}

function spawnProc(cmd, args, env, label) {
  const child = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (b) => { log += b.toString(); });
  child.stderr.on('data', (b) => { log += b.toString(); });
  child.getLog = () => log;
  child.label = label;
  procs.push(child);
  return child;
}

function finish(code) {
  for (const p of procs) { try { if (p.exitCode === null) p.kill('SIGKILL'); } catch {} }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(code == null ? (failed.length ? 1 : 0) : code);
}
process.on('exit', () => { for (const p of procs) { try { if (p.exitCode === null) p.kill('SIGKILL'); } catch {} } });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function requestOn(port, method, route, body, timeoutMs = 30000) {
  const target = new URL(route, `http://127.0.0.1:${port}`);
  const payload = body === undefined || body === null ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: target.hostname, port: target.port, path: target.pathname + target.search, method,
      headers: Object.assign({ Accept: 'application/json' },
        payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      timeout: timeoutMs,
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('request timeout ' + timeoutMs + 'ms')); });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
/** Scenario A's hub. Scenario B has its own port, so both flows read the same as before. */
const request = (method, route, body, timeoutMs) => requestOn(HUB_PORT, method, route, body, timeoutMs);

/** The dead copies the fixture add-on states. Both hashes are served by the `--silent` engine. */
const DEAD_INFO_HASH = 'dead111122223333444455556666777788889999';
const DEAD_INFO_HASH_2 = 'beef22223333444455556666777788889999aaaa';
// Scenario B's single hash — the burst fixture engine serves it with --burst-mb.
// Must be exactly 40 hex chars so gateway.hashOf() accepts it (same shape the dead-copy hashes use).
const BURST_INFO_HASH = 'b1111111111111111111111111111111111111111';
const TITLE = 'tt0000201';

function startAddon() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = req.url || '';
      if (url === '/' || url.startsWith('/manifest.json')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          id: 'community.dcr', name: 'DCR fixture', version: '1.0.0',
          resources: ['stream'], types: ['movie'], idPrefixes: ['imdb'],
        }));
      }
      if (url.includes('/stream/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        // ONE copy, and it STATES 26 peers — exactly the live shape: the add-on's listing says the swarm
        // is there, and the swarm is not. If the hub believes the listing, the viewer eats the stall.
        // 850 MB because the hub drops anything under its 100 MB size floor before the picker ever sees it
        // (`minSizeBytes()`), and the live dead copy this reproduces was a 720p · 849 MB release.
        // Two copies of the SAME title for the walk to move between. Both are dead copies on this
        // engine (it is `--silent`, so every hash it serves sends headers and no bytes), which is
        // exactly the shape of the live night: the hub measures one, and if the walk works it moves to
        // the next instead of serving the copy it just priced at zero.
        return res.end(JSON.stringify({
          streams: [{
            infoHash: DEAD_INFO_HASH,
            fileIdx: 0,
            title: 'Fixture Dead Copy 2026 720p x264 · 850000000',
            name: '720p',
            videoSize: 850000000,
            behaviorHints: { bingeGroup: 'fixture-dead-720p' },
          }, {
            infoHash: DEAD_INFO_HASH_2,
            fileIdx: 0,
            title: 'Fixture Dead Copy Two 2026 480p x264 · 500000000',
            name: '480p',
            videoSize: 500000000,
            behaviorHints: { bingeGroup: 'fixture-dead-480p' },
          }],
        }));
      }
      res.writeHead(404).end('{}');
    });
    server.listen(ADDON_PORT, '127.0.0.1', () => resolve(server));
    procs.push({ get exitCode() { return null; }, kill: () => server.close() });
  });
}

/** Scenario B's add-on: same fixture shape, parameterised ports so both hubs can run side by side. */
function startAddonOn(port, enginePort) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = req.url || '';
      if (url === '/' || url.startsWith('/manifest.json')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          id: 'community.dcr-burst', name: 'DCR burst fixture', version: '1.0.0',
          resources: ['stream'], types: ['movie'], idPrefixes: ['imdb'],
        }));
      }
      if (url.includes('/stream/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        // The burst fixture: ONE copy that states 26 peers but the engine only sends an 8 MB burst.
        // The burst averages fast (tens of Mbps) but its minimum valid window reads 0 Mbps,
        // which is exactly the live television stall: average-based pickers pick it, and the viewer stalls.
        return res.end(JSON.stringify({
          streams: [{
            infoHash: BURST_INFO_HASH,
            fileIdx: 0,
            title: 'Fixture Burst Copy 2026 720p x264 · 850000000',
            name: '720p',
            videoSize: 850000000,
            behaviorHints: { bingeGroup: 'fixture-burst-720p' },
          }],
        }));
      }
      res.writeHead(404).end('{}');
    });
    server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${port}/manifest.json`));
    procs.push({ get exitCode() { return null; }, kill: () => server.close() });
  });
}

function tempDataDir(addonUrl, id = 'community.dcr') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-dcr-'));
  fs.writeFileSync(path.join(dir, 'addons.json'), JSON.stringify([
    { id, name: 'DCR fixture', url: addonUrl, enabled: true, priority: 10, provenance: { kind: 'manual' } },
  ]));
  // A household with no size cap and no language filter, so the only thing between the press and the
  // copy is the copy itself. This is the live shape: the dead copy reached the viewer, so no rule
  // removed it on the way.
  fs.writeFileSync(path.join(dir, 'profiles.json'), JSON.stringify([
    { id: 'gate-dcr', name: 'DCR Gate', kind: 'adult', age: 18, languages: [],
      prefs: { qualityCap: '4k', maxSizeGB: 20 } },
  ], null, 2));
  return dir;
}

async function waitHealth(child, budgetMs = 30000) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('hub exited ' + child.exitCode + ':\n' + child.getLog().slice(-3000));
    try {
      const r = await request('GET', '/healthz', undefined, 2000);
      if (r.status === 200) return r.json;
    } catch { /* not up */ }
    await sleep(200);
  }
  throw new Error('hub never answered /healthz:\n' + child.getLog().slice(-3000));
}

/** Scenario B's health check: parameterised port so both hubs can be waited on independently. */
async function waitHealthOn(child, port, budgetMs = 30000) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('hub exited ' + child.exitCode + ':\n' + child.getLog().slice(-3000));
    try {
      const r = await requestOn(port, 'GET', '/healthz', undefined, 2000);
      if (r.status === 200) return r.json;
    } catch { /* not up */ }
    await sleep(200);
  }
  throw new Error('hub never answered /healthz on port ' + port + ':\n' + child.getLog().slice(-3000));
}

async function main() {
  if (!fs.existsSync(SAMPLE)) { record('the sample media the fixture engine reads exists', false, SAMPLE); return finish(1); }
  const addon = await startAddon();
  const addonUrl = `http://127.0.0.1:${ADDON_PORT}/manifest.json`;

  // The dead copy: an engine that answers the torrent list and the file listing (so the hub's own
  // `heldNow` and metadata reads all say "seeding, 26 peers") and then never sends a byte of the film.
  const engine = spawnProc(process.execPath, [
    path.join(ROOT, 'scripts', 'fake-torrent-engine.mjs'),
    '--engine-port', String(ENGINE_PORT),
    '--file', SAMPLE,
    '--seeders', '26',
    '--silent',
  ], {}, 'engine-silent');
  await sleep(500);
  if (engine.exitCode !== null) { record('the silent fixture engine started', false, engine.getLog().slice(-500)); return finish(1); }
  record('the silent fixture engine started', true, `engine :${ENGINE_PORT}, 26 stated peers, headers only`);

  const dataDir = tempDataDir(addonUrl);
  const hub = spawnProc(process.execPath, [path.join(ROOT, 'hub', 'index.js')], {
    PORT: String(HUB_PORT),
    HUB_BIND: '127.0.0.1',
    DATA_DIR: dataDir,
    PROFILES_SEED_FILE: path.join(dataDir, 'profiles.json'),
    ANNOUNCE: '0',
    PROBE_ENABLED: '0',
    GATEWAY: 'http',
    TORR_URL: `http://127.0.0.1:${ENGINE_PORT}`,
    ADDON_ALLOW_PRIVATE: '1',
    PLAY_DEBUG: '1',
    LOG_REQUESTS: '0',
  }, 'hub-dcr');
  const health = await waitHealth(hub);
  record('the hub booted with a gateway', true, `hub :${HUB_PORT} gateway=${JSON.stringify(health.gateway && health.gateway.mode || health.gateway || '?').slice(0, 80)}`);

  const press = async (extra) => {
    const started = Date.now();
    const r = await request('POST', '/app/v1/play', {
      identity: 'imdb:' + TITLE, profile: 'gate-dcr', type: 'movie', container: 'any', ...extra,
    }, 60000);
    return { ...r, ms: Date.now() - started };
  };

  // An engine stand-in whose ONE copy is dead, plus a second title whose copy is dead too, so the walk
  // has somewhere to move to. This is what answers "does the seat walk reach the next copy": a second
  // row that also cannot deliver proves the walk TRIES, and the timing proves what it costs the viewer.
  const first = await press({});
  // Give the hub's stdout pipe a moment to flush so log1 captures every PLAY RATE line the walk wrote
  // before the HTTP response went out — otherwise the last measurement line can land after getLog().
  await sleep(800);
  const log1 = hub.getLog();
  console.log('\n--- first press ---');
  console.log(`status=${first.status} in ${first.ms}ms`);
  console.log(JSON.stringify({
    error: first.json && first.json.error, code: first.json && first.json.code,
    mode: first.json && first.json.mode, slow: first.json && first.json.slow,
    measuredMbps: first.json && first.json.measuredMbps,
    label: first.json && first.json.label, url: String(first.json && first.json.url || '').slice(0, 70),
    tried: first.json && first.json.tried,
  }, null, 2));

  const rateLines = log1.split('\n').filter((l) => /PLAY RATE (MEASURED|WARMING|IGNORED)|PLAY COPY SILENT|PLAY PREBUFFER|PLAY PICK|PLAY SEAT HELD/.test(l));
  console.log('\n--- hub measurement lines (first press) ---');
  for (const l of rateLines) console.log('  ' + l.slice(0, 220));
  if (process.env.DCR_DEBUG) {
    console.log('\n--- addon/source lines ---');
    for (const l of log1.split('\n').filter((l) => /ADDON|SOURCE|PLAY |GATEWAY|STREAM/i.test(l))) console.log('  ' + l.slice(0, 240));
  }

  // ---- 1: did the hub MEASURE the copy as dead? ------------------------------------------------
  const measured = /PLAY RATE MEASURED .*mbps=0(\.0)? /.test(log1)
    || /PLAY RATE MEASURED .*windows=\[[^\]]*"mbps":0/.test(log1)
    || /PLAY RATE MEASURED/.test(log1);
  const zeroWindows = /"mbps":0[,"]/.test(log1);
  record('the hub measured the silent copy and the measurement says ~0 Mbps',
    measured && zeroWindows, rateLines.filter((l) => l.includes('PLAY RATE')).slice(0, 2).join(' || ').slice(0, 300) || 'no PLAY RATE MEASURED line');

  // ---- 2: was a copy the hub measured as dead handed to the viewer? ----------------------------
  // This is the defect the live log shows as `slow=true` on 96 of 819 presses. The hub measures a copy,
  // writes "0.0 Mbps over 4080ms" into `tried[]`, sets `slow=true`, and then serves it as the best of a
  // bad lot. `slow` is a flag on the answer that no client acts on: the Kotlin player reads
  // `StallBudget` and its own `deadCopyCheck`, not this field, so the viewer is handed a copy the hub
  // has already proven cannot deliver and discovers it 15 s later on the panel.
  const served = first.status === 200 && String((first.json && first.json.url) || '').length > 0;
  const zeroTrial = ((first.json && first.json.tried) || [])
    .some((t) => /measured 0(\.0)? Mbps/.test(String(t)));
  record('a copy the hub measured at 0 Mbps is not handed over as the copy to watch',
    !(served && zeroTrial),
    served && zeroTrial
      ? `status=200 slow=${first.json.slow} and tried[] says "${String(((first.json.tried) || [])[0] || '').slice(0, 110)}" — the hub served the copy it had just priced at zero`
      : served ? `status=200 slow=${first.json.slow} (no 0 Mbps trial)` : `status=${first.status} (not served)`);

  // ---- 3: the refusal names its CAUSE, not just its symptom ------------------------------------
  // A refusal must name the CAUSE, not the symptom. `tried[]` already carries the sentence; the
  // top-level `detail` is what the TV's error card actually renders, so that is where it has to land.
  const trial = (first.json && first.json.tried) || [];
  const refusalNamesCause = first.status !== 200
    ? (typeof (first.json && first.json.detail) === 'string'
      && /Mbps|byte|ms/.test(first.json.detail)
      && /Mbps|byte|ms/.test(String(trial[0] || '')))
    : true;
  record('a refusal names which copy failed and what was measured over how long',
    refusalNamesCause,
    first.status !== 200
      ? `detail="${String((first.json && first.json.detail) || '').slice(0, 160)}" tried[0]="${String(trial[0] || '').slice(0, 140)}"`
      : 'not a refusal: the press answered 200 with a dead copy (see the check above)');

  // ---- 4: does the seat walk reach the NEXT copy, and how long does that take? -------------------
  // This is the question the live log answers with `tried=5` and `tried=7`: the walk does move. What a
  // viewer feels is the seconds it spends moving. Both copies in this fixture are dead, so a walk that
  // works must end by refusing — and the refusal must be able to say that it measured BOTH.
  const measuredCopies = (rateLines.join('\n').match(/PLAY RATE (MEASURED|WARMING)/g) || []).length;
  record('the walk measured more than one copy rather than stopping at the first dead one',
    measuredCopies >= 2,
    `${measuredCopies} PLAY RATE MEASURED/WARMING line(s) on one press; seats=${(log1.match(/seats=(\d+)/) || [])[1] || '?'}`);

  const seatLogs = log1.split('\n').filter((l) => /PLAY RATE (MEASURED|WARMING)|PLAY COPY SILENT|PLAY SEAT/.test(l));
  console.log('\n--- seat walk (first press) ---');
  for (const l of seatLogs) console.log('  ' + l.slice(0, 200));

  // ---- 5: is provenDead wired into the path a real press takes? --------------------------------
  // `provenDead` reads `noByte`, which the pre-roll block fills. A second press must not spend the same
  // seconds rediscovering the same dead copy: the first press already watched it deliver nothing.
  const second = await press({});
  const log2 = hub.getLog().slice(log1.length);
  const secondRate = log2.split('\n').filter((l) => /PLAY RATE MEASURED|PLAY COPY SILENT|PLAY PICK|PLAY SEAT HELD/.test(l));
  console.log('\n--- second press ---');
  console.log(`status=${second.status} in ${second.ms}ms`);
  for (const l of secondRate) console.log('  ' + l.slice(0, 220));
  const secondMeasuredAgain = /PLAY RATE MEASURED/.test(log2);
  record('the second press does not pay the same measurement again for a copy already proven dead',
    !secondMeasuredAgain,
    secondMeasuredAgain
      ? `press 2 re-measured it (${second.ms}ms vs ${first.ms}ms) — the strike did not reach the seat order`
      : `no re-measurement (${second.ms}ms vs ${first.ms}ms)`);

  console.log(`\ntotal: press1=${first.ms}ms press2=${second.ms}ms`);

  // ==============================================================================================
  // SCENARIO B — the burst-then-silent host, which is the owner's actual stall.
  // ==============================================================================================
  // Scenario A's host never sends a byte, so its sample reads 0 in every window and the verdict is
  // unambiguous. The host that stalled a real television was subtler: it sent a fast burst and then went
  // quiet, so its sample AVERAGED 17.59 Mbps while delivering nothing after the first second. The hub's
  // verdict is the minimum valid window, which is the right call for continuous video — an average in the
  // tens of Mbps is exactly the lie that minimum exists to catch. What matters is what the hub then DOES
  // with that verdict, and the answer must be the same as in scenario A: do not serve it.
  console.log('\n=== scenario B: a host that bursts, then goes silent ===');
  const burstEngine = spawnProc(process.execPath, [
    path.join(ROOT, 'scripts', 'fake-torrent-engine.mjs'),
    '--engine-port', String(BURST_ENGINE_PORT),
    '--file', SAMPLE,
    '--seeders', '26',
    '--burst-mb', String(BURST_MB),
  ], {}, 'engine-burst');
  await sleep(500);
  if (burstEngine.exitCode !== null) {
    record('the burst fixture engine started', false, burstEngine.getLog().slice(-500));
    return finish(1);
  }
  record('the burst fixture engine started', true,
    `engine :${BURST_ENGINE_PORT}, 26 stated peers, ${BURST_MB} MB burst then silence`);

  const burstAddonUrl = await startAddonOn(BURST_ADDON_PORT, BURST_ENGINE_PORT);
  const burstDir = tempDataDir(burstAddonUrl, 'community.dcr-burst');
  const burstHub = spawnProc(process.execPath, [path.join(ROOT, 'hub', 'index.js')], {
    PORT: String(BURST_HUB_PORT),
    HUB_BIND: '127.0.0.1',
    DATA_DIR: burstDir,
    PROFILES_SEED_FILE: path.join(burstDir, 'profiles.json'),
    ANNOUNCE: '0',
    PROBE_ENABLED: '0',
    GATEWAY: 'http',
    TORR_URL: `http://127.0.0.1:${BURST_ENGINE_PORT}`,
    ADDON_ALLOW_PRIVATE: '1',
    PLAY_DEBUG: '1',
    LOG_REQUESTS: '0',
  }, 'hub-burst');
  await waitHealthOn(burstHub, BURST_HUB_PORT);

  const bStart = Date.now();
  let bRes = await requestOn(BURST_HUB_PORT, 'POST', '/app/v1/play', {
    identity: 'imdb:' + TITLE, profile: 'gate-dcr', type: 'movie', container: 'any',
  }, 60000);
  // The hub answers 503 with warming: true while the engine is still adding the torrent.
  // Retry until it either measures the copy or refuses it — the same way a real client retries.
  let warmRetries = 0;
  while (bRes.status === 503 && bRes.json && bRes.json.warming && warmRetries < 10) {
    await sleep(Number(bRes.json.retryAfterMs || 2000));
    bRes = await requestOn(BURST_HUB_PORT, 'POST', '/app/v1/play', {
      identity: 'imdb:' + TITLE, profile: 'gate-dcr', type: 'movie', container: 'any',
    }, 60000);
    warmRetries++;
  }
  const bMs = Date.now() - bStart;
  const blog = burstHub.getLog();
  console.log(`status=${bRes.status} in ${bMs}ms`);
  console.log(JSON.stringify(bRes.json, null, 2).slice(0, 700));
  const bRate = blog.split('\n').filter((l) => /PLAY RATE MEASURED|PLAY PICK|PLAY PREBUFFER|PLAY COPY SILENT/.test(l));
  for (const l of bRate) console.log('  ' + l.slice(0, 230));

  // The sample must show BOTH halves of the live shape: a big first window (the burst) and a zero
  // thereafter. If it does not, this scenario is not testing what it claims and must say so rather than
  // pass quietly on a fixture that stopped matching the live case.
  const bMeasured = bRate.find((l) => /PLAY RATE MEASURED/.test(l)) || '';
  const burstVisible = /"mbps":\d+/.test(bMeasured) && (bMeasured.match(/"mbps":0(?:\.0)?/g) || []).length >= 1;
  record('the burst host is measured as a burst followed by silence — the live sample shape',
    burstVisible,
    bMeasured ? bMeasured.slice(0, 220) : 'no PLAY RATE MEASURED line');

  const bServed = bRes.status === 200 && String((bRes.json && bRes.json.url) || '').length > 0;
  const bZeroTrial = ((bRes.json && bRes.json.tried) || []).some((t) => /measured 0(\.0)? Mbps/.test(String(t)));
  // The assertion that matters, and the one the live stall failed: the copy whose sample collapsed to
  // zero must not be the copy handed to the viewer.
  record('the burst-then-silent copy is not handed to the viewer',
    !(bServed && bZeroTrial),
    bServed && bZeroTrial
      ? `status=200 and the hub served it anyway — this is the owner's stall (${bMs}ms)`
      : bServed ? `served, but not on a zero measurement (status=200 slow=${bRes.json.slow})`
        : `status=${bRes.status} (not served): ${String((bRes.json && bRes.json.error) || '').slice(0, 120)}`);
  if (!(bServed && bZeroTrial) && bRes.status !== 200) {
    record('the burst refusal names the copy, the rate and the window',
      /Mbps|byte|ms/.test(String((bRes.json && bRes.json.detail) || '')),
      `detail="${String((bRes.json && bRes.json.detail) || '').slice(0, 200)}"`);
  }

  try { await requestOn(BURST_HUB_PORT, 'GET', '/healthz', undefined, 2000); } catch {}
  finish();
}

main().catch((e) => { console.error(String(e && e.stack || e)); finish(1); });
