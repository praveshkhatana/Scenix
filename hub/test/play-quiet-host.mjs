#!/usr/bin/env node
/*
 * hub/test/play-quiet-host.mjs — does a host that went silent on one press stay out of the way
 * on the next?
 *
 * Direct addon urls are signed and unique per press, so the per-url memory the picker keeps never
 * meets the same copy twice: the host that answered headers and then said nothing two minutes ago
 * looks brand new on the next press, and the viewer waits for the same silence again. The fix
 * remembers the fact at the level it belongs to — the host — for a few minutes, escalating with
 * repeats, and the walk skips it while other copies stand (hub/index.js `quietHost`).
 *
 * Fixture shape: one add-on offering two direct copies of the same film.
 *  - The quiet host answers with headers and then never writes a byte, exactly the EETHA-shaped
 *    failure measured live: `no byte of it arrived in 4083ms (host silent)`.
 *  - The healthy host answers slowly — under the play floor on purpose, so the walk cannot stop at
 *    it before the quiet copy has been measured and remembered.
 * Press one must measure the quiet copy and log the silence. Press two must skip that host on the
 * strength of the memory and log the skip. Both presses must still reach an answer.
 *
 *   node hub/test/play-quiet-host.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { bootHub, die, finish } from './_hub.mjs';

const MOVIE_ID = 'tt9876501';
const IDENTITY = 'imdb:' + MOVIE_ID;
const NAME = 'Quiet Test Film (2024)';
const PROFILE = { id: 'gate-quiet', name: 'Gate Quiet', kind: 'adult', age: 40, languages: [] };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

// Answers headers immediately, then holds the socket open without writing a single byte. The probe
// times out with zero bytes on the wire — the shape the quiet-host memory is keyed on.
async function startQuietHost() {
  const server = http.createServer((req, res) => {
    if (!req.url.startsWith('/quiet.mp4')) { res.writeHead(404).end(); return; }
    res.writeHead(200, {
      'content-type': 'video/mp4',
      'accept-ranges': 'bytes',
      'content-length': String(4 * 1024 * 1024 * 1024),
    });
    // Deliberately never ends: the walk gives up after its measurement budget.
    res.once('close', () => {});
  });
  return { server, port: await listen(server) };
}

// Answers fast but crawls: 2 KB every 50 ms is roughly 0.3 Mbps, under the 500 KB/s play floor, so
// the walk never stops here and always gets as far as measuring the quiet copy first.
async function startSlowHost() {
  const server = http.createServer((req, res) => {
    if (!req.url.startsWith('/slow.mp4')) { res.writeHead(404).end(); return; }
    res.writeHead(200, {
      'content-type': 'video/mp4',
      'accept-ranges': 'bytes',
      'content-length': String(64 * 1024 * 1024),
    });
    const pump = setInterval(() => {
      if (res.destroyed || res.writableEnded) return clearInterval(pump);
      res.write(Buffer.alloc(2048, 7));
    }, 50);
    res.once('close', () => clearInterval(pump));
  });
  return { server, port: await listen(server) };
}

function startAddon(streams) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const send = (obj) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (u.pathname === '/manifest.json') {
        return send({ id: 'community.fixturequiet', version: '1.0.0', name: 'Fixture quiet-host add-on',
          resources: ['meta', 'stream'], types: ['movie'], idPrefixes: ['imdb:'] });
      }
      const mm = /^\/meta\/movie\/(.+)\.json$/.exec(u.pathname);
      if (mm) {
        return send({ meta: { id: 'imdb:' + mm[1], type: 'movie', name: NAME, year: '2024',
          genres: ['Drama'], certification: 'PG' } });
      }
      const m = /^\/stream\/movie\/(.+)\.json$/.exec(u.pathname);
      if (m) return send({ streams: m[1] === MOVIE_ID ? streams : [] });
      return send({ streams: [] });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

const shown = (log) => log.split('\n').filter((l) => /PLAY |READAHEAD/.test(l)).slice(-40).join('\n');

// The walk's per-copy explanations travel in the play response (`tried` / `why`) as well as the log
// depending on the outcome, so evidence is the union of both surfaces.
const evidence = (json, log) => JSON.stringify(json && json.json ? json.json : json || {}) + '\n' + (log || '');

async function main() {
  const quiet = await startQuietHost();
  const slow = await startSlowHost();
  const streams = [
    // Sizes are chosen so the ranking puts the quiet copy in an early seat: the last seat of the
    // walk is deliberately exempt from the silence marking (it always gets its chance), so a quiet
    // copy parked last would prove nothing. Measured: the queue ordered a 2 GB seat ahead of an
    // 8 GB seat whatever order the add-on listed them in.
    { name: `${NAME}\n1080p WEB-DL x264\n💾 2.0 GB 👤 90`,
      title: `${NAME} 1080p WEB-DL x264 GRP 💾 2.0 GB 👤 90`,
      url: `http://127.0.0.1:${quiet.port}/quiet.mp4` },
    { name: `${NAME}\n1080p WEB-DL x264\n💾 8.0 GB 👤 10`,
      title: `${NAME} 1080p WEB-DL x264 GRP 💾 8.0 GB 👤 10`,
      url: `http://127.0.0.1:${slow.port}/slow.mp4` },
  ];
  const addon = await startAddon(streams);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-quiet-addons-'));
  const addonsFile = path.join(dir, 'addons.json');
  fs.writeFileSync(addonsFile, JSON.stringify([
    { id: 'community.fixturequiet', name: 'Fixture quiet-host add-on',
      url: `http://127.0.0.1:${addon.port}/manifest.json`, enabled: true, priority: 10,
      provenance: { kind: 'manual' } },
  ]));
  const defaultsFile = path.join(dir, 'defaults.json');
  fs.writeFileSync(defaultsFile, '[]');

  let hub = null;
  try {
    hub = await bootHub({
      label: 'play-quiet-host',
      profiles: [PROFILE],
      env: { ADDONS_FILE: addonsFile, DEFAULT_ADDONS_FILE: defaultsFile,
        ADDON_ALLOW_PRIVATE: '1', GATEWAY: 'off', PLAY_DEBUG: '1' },
    });

    const press = () => hub.post('/app/v1/play', { identity: IDENTITY, type: 'movie', profile: PROFILE.id });

    const t1 = Date.now();
    const first = await press();
    const firstMs = Date.now() - t1;
    await wait(500); // the hub answers, then writes its lines
    assert.ok(/host silent/i.test(evidence(first, hub.log())),
      `press one did not record the silence (status ${first.status}):\n${shown(hub.log())}`);

    // A 503 here leaves a warming memo that is replayed for two seconds; pressing inside that window
    // would answer from the memo and never walk, so the skip proof would measure nothing.
    await wait(2600);

    const t2 = Date.now();
    const second = await press();
    const secondMs = Date.now() - t2;
    await wait(600);
    assert.ok(second.status === 200 || second.status === 503,
      `press two answered ${second.status}: ${JSON.stringify(second.json).slice(0, 200)}`);
    assert.ok(/went quiet/i.test(evidence(second, hub.log())),
      `press two did not skip the quiet host:\n${shown(hub.log())}`);
    assert.ok(secondMs <= firstMs + 1500,
      `press two took ${secondMs}ms against press one's ${firstMs}ms — the skip bought nothing`);

    const elapsed = ((Date.now() - t1) / 1000).toFixed(1);
    finish('PLAY QUIET HOST', `${IDENTITY}: a host that answered headers and went silent was measured `
      + `once (${firstMs}ms, status ${first.status}) and skipped on the next press on the strength of `
      + `the host memory (${secondMs}ms, status ${second.status}); elapsed=${elapsed}s`);
  } catch (error) {
    console.error('--- hub log (play/readahead lines) ---\n' + shown(hub ? hub.log() : ''));
    throw error;
  } finally {
    if (hub) await hub.close();
    quiet.server.close();
    slow.server.close();
    addon.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch(die);