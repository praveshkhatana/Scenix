/*
 * hub/test/_hub.mjs — shared harness for the server-bound tests in this directory.
 *
 * It is not a test, and the runner treats it as a helper because its name starts with `_`.
 *
 * Every test here boots a real `node hub/index.js` with a throwaway DATA_DIR on a port in 8800-8819 and
 * talks to it over HTTP, the way the TV does. That is deliberate: the thing that breaks in this product is
 * the answer a client receives, not an internal function's return value, and a test that only imports
 * internals can pass while the route underneath it is wrong.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// Every hub this file starts is a separate OS process, and a gate that dies somewhere other than its own
// `close()` — its watchdog fired, an assertion threw, the runner signalled it — never reaches that cleanup.
// On a shared box the leak feeds itself: a stranded hub holds a port out of the test band and adds load that
// makes the next gate miss its budget, which strands another hub. So the children are tracked here and killed
// when this process ends by any route, including a signal. A gate that exits cleanly still closes gracefully
// through `close()`; this is the net under everything else.
const startedHubs = new Set();
let reaping = false;
function reapHubs() {
  if (reaping) return;
  reaping = true;
  for (const child of startedHubs) {
    try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); } catch {}
  }
}
// A hub gate that dies on an assertion takes its child's log with it. bootHub surfaces that log only when the
// *boot* fails, so an assertion like `the fixture title resolved: {"error":"not found"}` arrives with no record of
// the add-on timeout behind it — measured 2026-11-16 in a 64-gate `--full` sweep, where the one red hub row gave a
// verdict and nothing else, while the same gate was green standalone minutes later. The tails are kept here and
// printed on any non-zero exit, which turns "re-run it and hope" into something a reader can diagnose. An attempt
// whose log bootHub already threw with is skipped, so nothing prints twice. Set HUB_LOG_TAIL=0 to silence.
const hubTails = [];
const HUB_SIGNAL_RE = /ADDON HOST DOWN|ADDON UPSTREAM FAIL|PLAY RULES REMOVED|PLAY UPSTREAM DOWN|EADDRINUSE|ECONNREFUSED|ETIMEDOUT|timeout|did not answer|exited [0-9]/i;
function printHubTails() {
  if (process.env.HUB_LOG_TAIL === '0' || !hubTails.length) return;
  const shown = hubTails.slice(-4).filter((t) => !t.printed && t.get().trim());
  if (!shown.length) return;
  console.error(`\n--- hub logs from this run (${shown.length} child hub(s)) ---`);
  for (const t of shown) {
    const text = t.get();
    // A hub that booted healthy spends its log on budget chatter, so the last 900 characters are usually the
    // least interesting ones. Name the failure lines first, then show the raw tail for context.
    const signals = text.split('\n').filter((l) => HUB_SIGNAL_RE.test(l)).slice(-8);
    console.error(`[label=${t.label} port=${t.port} attempt=${t.attempt}] ` +
      `${signals.length ? signals.join('\n') : '(no failure-shaped lines in the log)'}\n` +
      `  …tail: ${text.slice(-500).replace(/\n/g, '\n  ')}`);
  }
}
process.on('exit', (code) => { if (code) printHubTails(); reapHubs(); });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(signal, () => {
    reapHubs();
    process.exit(128 + (os.constants.signals[signal] || 1));
  });
}
/** Hubs this file started that have not exited yet — printed by the runner when a row goes red. */
export const hubsAlive = () => startedHubs.size;

const PORT_MIN = Number(process.env.TEST_PORT_MIN || 8800);
const PORT_MAX = Number(process.env.TEST_PORT_MAX || 8899);

function isFree(port) {
  return new Promise((resolve) => {
    // Bind the wildcard address, not 127.0.0.1: on macOS a loopback bind can succeed while another
    // process already owns `*:port`, and the test then talks to somebody else's hub.
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '0.0.0.0', () => probe.close(() => resolve(true)));
  });
}

/** The port the runner assigned this test, or the next free one in the test band, or ephemeral. */
export async function pickPort(skip = []) {
  const taken = new Set(skip);
  const given = Number(process.env.TEST_PORT);
  if (Number.isInteger(given) && given >= PORT_MIN && given <= PORT_MAX && !taken.has(given) && await isFree(given)) return given;
  // Rotate the scan by the process id. Two tests running at once otherwise both reach for 8800 first, and
  // whichever loses the race has its hub killed by EADDRINUSE between the probe and the listen.
  const span = PORT_MAX - PORT_MIN + 1;
  const offset = (process.pid + (Number.isInteger(given) ? given : 0)) % span;
  for (let i = 0; i < span; i++) {
    const port = PORT_MIN + ((offset + i) % span);
    if (!taken.has(port) && await isFree(port)) return port;
  }
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

/** A request to a hub-shaped URL, JSON in and out, no dependencies. */
export function request(base, method, route, body, headers = {}, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const target = new URL(route, base);
    const payload = body === undefined || body === null ? '' : JSON.stringify(body);
    const req = http.request({
      host: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method,
      headers: Object.assign(
        { Accept: 'application/json' },
        payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
        headers,
      ),
    }, (res) => {
      const chunks = [];
      let settled = false;
      res.on('data', (chunk) => chunks.push(chunk));
      const finish = () => {
        if (settled) return;
        settled = true;
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (e) { /* not JSON: the caller can read text */ }
        resolve({ status: res.statusCode || 0, headers: res.headers, text, json });
      };
      res.on('end', finish);
      res.on('close', finish);
      res.on('error', finish);
    });
    armDeadline(req, timeoutMs, 'request timed out after ' + timeoutMs + 'ms: ' + method + ' ' + route);
    req.once('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * Absolute deadline, not a socket idle timer. The hub's read-ahead `serve` deliberately never cuts a body
 * on a clock (hub/core/readahead.js: BODY_WAIT_MS), so a stalled cushion dribbles bytes forever instead of
 * going quiet, and an idle timer would never fire.
 */
function armDeadline(req, ms, message) {
  const timer = setTimeout(() => {
    if (process.env.TEST_TRACE) console.error(`trace deadline ${ms}ms firing`);
    req.destroy(new Error(message));
  }, ms);
  req.once('close', () => {
    if (process.env.TEST_TRACE) console.error('trace request closed, deadline disarmed');
    clearTimeout(timer);
  });
}

/** Raw bytes for a URL, with an optional Range header — what a player actually asks for. */
export function fetchRaw(url, headers = {}, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const received = { bytes: 0 };
    let settled = false;
    const req = http.request({
      host: target.hostname, port: target.port, path: target.pathname + target.search,
      method: 'GET', headers,
    }, (res) => {
      const chunks = [];
      let ended = false;
      res.on('data', (chunk) => { chunks.push(chunk); received.bytes += chunk.length; });
      // `end` means the server said it was done. `close` can arrive without it, which is how a client
      // learns that a promised body stopped early — resolving on both, and saying which, is the only way a
      // test can tell "the whole file" from "the hub hung up on us".
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks), complete: ended });
      };
      res.on('end', () => { ended = true; finish(); });
      res.on('close', finish);
      res.on('error', finish);
    });
    armDeadline(req, timeoutMs, `fetch timed out after ${timeoutMs}ms having received ${received.bytes} bytes: ${url}`);
    req.once('error', (error) => { if (!settled) { settled = true; reject(error); } });
    req.end();
  });
}

/** Deterministic pseudo-random bytes: a media stand-in that is not compressible and is byte-comparable. */
export function fixtureBytes(sizeBytes) {
  const out = Buffer.alloc(sizeBytes);
  let block = crypto.createHash('sha256').update('scenix-test-fixture').digest();
  for (let at = 0; at < sizeBytes; at += block.length) {
    block.copy(out, at, 0, Math.min(block.length, sizeBytes - at));
    block = crypto.createHash('sha256').update(block).digest();
  }
  return out;
}

/**
 * Boot one isolated hub. `dataDir`/`mediaDir` are created under the system temp directory and removed by
 * `close()`, so a failed test cannot leave a household's state behind.
 */
/**
 * Boot a hub over a throwaway DATA_DIR.
 *
 * `profiles` matters more than it looks: a `profile` in a play body is an **ID** resolved by
 * `store.profile(id)` (hub/index.js:7181), and an unknown ID — including a made-up one like `'default'`, or an
 * inline object stringifying to `[object Object]` — falls back to `list[0]` of the store's profiles
 * (hub/core/store.js:312). DATA_DIR does move the store now (hub/index.js:82), which is a change from the
 * state this helper was written against: a gate that never seeds profiles used to rank for whoever's machine
 * the checkout lives on (measured: `Adult 1`, Hindi/English) because every test hub shared hub/data with the
 * developer's own hub. Two consequences worth knowing. A test that pins a title writes into its own throwaway
 * directory now, so a pin cannot leak into the next run of another gate — that leak is what made
 * scripts/check-client-torrent-handoff.mjs's free-space record look non-deterministic. And a gate that still
 * wants a specific household must name one: pass `profiles`, or seed `profiles.json` in DATA_DIR, because the
 * fallback is now the repo's own profiles file rather than somebody's living data.
 *
 * NOTE for whoever edits this: a `profileId` a gate invents is NOT a household member. The store refused to
 * create one (hub/core/store.js `patchProfile`), and the TV showed the cost for one whole build: two nameless
 * "?" avatars on the Who's-watching screen, written by `test/play-decision-ladder.mjs` and
 * `test/audio-preference-user-data.mjs` when the profile store still resolved to hub/data/profiles.json even
 * though DATA_DIR moved. `hub/test/profiles-write-guard.mjs` asserts both that a patch now fails and that no
 * nameless record can come back out.
 */
export async function bootHub({ env = {}, timeoutMs = 20000, deadlineMs = 60000, label = 'hub/test', profiles, seedFiles = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `scenix-${label}-data-`));
  // DATA_DIR moves media settings and the gateway caches, but not the profile store, so the household file has
  // to be handed over explicitly. Honoured in every mode; a top-level array is fine.
  // Files the hub expects to find already sitting in DATA_DIR (`addons.json`, `tracks.json`, …). A gate that
  // wants a gateway source has to mount an add-on before the hub reads its store, and the store is not something
  // a running hub will accept by POST on the terms a fixture needs.
  for (const [name, value] of Object.entries(seedFiles)) {
    fs.writeFileSync(path.join(dataDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  }
  const seedEnv = {};
  if (Array.isArray(profiles) && profiles.length) {
    const file = path.join(dataDir, 'gate-profiles.json');
    fs.writeFileSync(file, JSON.stringify(profiles));
    seedEnv.PROFILES_SEED_FILE = file;
  }
  // Every hub in this repo answers /healthz with its own HUB_ID. Naming it makes "is this the hub I
  // started, or somebody else's dev hub on the same port?" a question with an answer.
  const hubId = `scenix-test-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  let attempt = 0;
  const startedAt = Date.now();
  const triedPorts = [];
  for (;;) {
    if (startedAt + deadlineMs < Date.now()) {
      fs.rmSync(dataDir, { recursive: true, force: true });
      throw new Error(`no free hub port answered in ${label} within ${deadlineMs}ms (tried ${triedPorts.join(', ')})`);
    }
    attempt++;
    const port = await pickPort(triedPorts);
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [path.join(ROOT, 'hub', 'index.js')], {
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        PORT: String(port),
        HUB_BIND: '127.0.0.1',
        HUB_ID: hubId,
        DATA_DIR: dataDir,
        ANNOUNCE: '0',
        PROBE_ENABLED: '0',
        GATEWAY: 'off',
        LOG_REQUESTS: '0',
        // Native providers mount in every gate (the addons mirror enables them at boot). Community
        // Index would otherwise reach the real internet from every search-bearing test; a dead
        // endpoint keeps that mount hermetic and fails over in milliseconds. Gates that exercise
        // the provider pass COMMUNITY_INDEX_ENDPOINTS themselves (caller env wins over this).
        COMMUNITY_INDEX_ENDPOINTS: process.env.COMMUNITY_INDEX_ENDPOINTS || 'http://127.0.0.1:1',
      }, seedEnv, env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    startedHubs.add(child);
    child.once('exit', () => startedHubs.delete(child));
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { log += chunk; });
    child.stderr.on('data', (chunk) => { log += chunk; });
    const tailEntry = { label, port, attempt, get: () => log };
    hubTails.push(tailEntry);

    const stop = async () => {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => {
          const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
    };

    const deadline = Date.now() + timeoutMs;
    let mine = false;
    let answeredByOther = false;
    let diedOf = null;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        // Somebody grabbed the port between the probe and the listen. Try the next one; anything else is
        // a real failure and the log says so.
        if (/EADDRINUSE/.test(log) && attempt < 6) { diedOf = 'eaddrinuse'; break; }
        fs.rmSync(dataDir, { recursive: true, force: true });
        tailEntry.printed = true; // this throw carries the log itself
        throw new Error(`hub exited ${child.exitCode} during boot:\n${log.slice(-4000)}`);
      }
      try {
        const answer = await request(base, 'GET', '/healthz');
        if (answer.status === 200 && answer.json?.hub === hubId) { mine = true; break; }
        if (answer.status === 200) answeredByOther = true; // something else owns this port
      } catch (e) { /* not listening yet */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (mine) {
      return {
        port,
        base,
        hubId,
        dataDir,
        log: () => log,
        get: (route, headers) => request(base, 'GET', route, undefined, headers),
        post: (route, body, headers) => request(base, 'POST', route, body, headers),
        put: (route, body, headers) => request(base, 'PUT', route, body, headers),
        del: (route, body, headers) => request(base, 'DELETE', route, body, headers),
        close: async () => { await stop(); fs.rmSync(dataDir, { recursive: true, force: true }); },
      };
    }

    // The port was taken by a hub that is not ours (a developer's own instance, or a sibling test).
    await stop();
    if ((answeredByOther || diedOf === 'eaddrinuse') && attempt < 6) {
      triedPorts.push(port);
      continue;
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
    tailEntry.printed = true; // this throw carries the log itself
    throw new Error(`hub did not answer /healthz as itself within ${timeoutMs}ms ` +
      `(answeredByOther=${answeredByOther}, attempts=${attempt}):\n${log.slice(-4000)}`);
  }
}

/** A stand-in for an internet origin: ranged GETs, so read-ahead has something honest to pull. */
export function startOrigin(bytes) {
  const server = http.createServer((req, res) => {
    const range = /^bytes=(\d*)-(\d*)$/i.exec(String(req.headers.range || ''));
    if (!range) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length), 'Accept-Ranges': 'bytes' });
      return res.end(bytes);
    }
    const begin = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
    if (begin > end || begin >= bytes.length) {
      res.writeHead(416, { 'Content-Range': `bytes */${bytes.length}` });
      return res.end();
    }
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(end - begin + 1),
      'Content-Range': `bytes ${begin}-${end}/${bytes.length}`,
      'Accept-Ranges': 'bytes',
    });
    res.end(bytes.subarray(begin, end + 1));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/media.mkv`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

/** Print a readable failure and exit non-zero, so the runner's table says why. */
export function finish(label, detail) {
  console.log(`${label} OK${detail ? ' — ' + detail : ''}`);
  process.exit(0);
}

export function die(error) {
  console.error(String(error && error.message ? error.message : error));
  if (error && error.stack) console.error(error.stack.split('\n').slice(1, 6).join('\n'));
  process.exit(1);
}
