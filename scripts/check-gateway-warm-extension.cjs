#!/usr/bin/env node
/*
 * A warm budget should expire on evidence, not on a clock.
 *
 * After the BEP 3 fixes landed in the built-in engine, the measured shape of a healthy swarm changed: the
 * first peer bitfield arrives 12-14 s after the torrent is added and ~8 MB of verified bytes exist by
 * 12-20 s. The hub's own prepare budget (`GATEWAY_WARM_MS`, default 15 s) expired inside that window, so a
 * press answered "still warming", the panel retried, and the retry paid the whole ramp again -- which is a
 * large part of a 57 s cold press on a real panel. One extension, granted only while the engine reports
 * peers actually handing pieces over, turns that into one longer wait instead of several wasted ones. A
 * dead swarm must still fail fast, because the walk has other copies to try.
 *
 * This gate drives `gateway.prepare` directly against `scripts/fake-torrent-engine.mjs` with a budget far
 * shorter than the fixture's metadata time, so both halves are forced rather than waited for:
 *   - a ramping swarm (pieces arriving) -> the extension fires and the copy is prepared;
 *   - the same fixture with `--no-swarm` -> no extension, an honest early failure.
 */
'use strict';

const { spawn } = require('child_process');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const ENGINE_PORT = Number(process.env.WARM_TEST_PORT || 8432);
const HASH = 'ab12cd34ef56ab78cd90ef12ab34cd56ef78ab90';

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + '  — ' + detail);
}

function startEngine(args, logLines) {
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'fake-torrent-engine.mjs'),
    '--port', String(ENGINE_PORT), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (c) => logLines.push(String(c)));
  child.stderr.on('data', (c) => logLines.push(String(c)));
  return child;
}

function waitReady(timeoutMs) {
  const until = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get('http://127.0.0.1:' + ENGINE_PORT + '/', (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        if (Date.now() > until) return reject(new Error('fixture engine never answered'));
        setTimeout(tick, 120);
      });
    };
    tick();
  });
}

async function runCase(label, engineArgs, hookLines) {
  const logLines = [];
  const engine = startEngine(engineArgs, logLines);
  await waitReady(8000);
  // Fresh import per case: the module reads its budget and TORR_URL at load time and caches `prepared`.
  const gatewayPath = path.join(ROOT, 'hub', 'core', 'gateway.js');
  delete require.cache[require.resolve(gatewayPath)];
  const gateway = require(gatewayPath);
  const t0 = Date.now();
  let captured = '';
  const out = await gateway.prepare({ hash: HASH, url: 'magnet:?xt=urn:btih:' + HASH }, 60000);
  const ms = Date.now() - t0;
  const all = logLines.join('') + (hookLines ? hookLines.join('') : '');
  engine.kill('SIGTERM');
  return { out, ms, all };
}

async function main() {
  // The hub's prepare budget: shorter than the fixture's metadata time on purpose, so the only way the
  // ramping case can succeed is by honouring the swarm's own evidence.
  process.env.GATEWAY = 'http';
  process.env.TORR_URL = 'http://127.0.0.1:' + ENGINE_PORT;
  process.env.GATEWAY_WARM_MS = '1500';

  const hubLog = [];
  const origLog = console.log;
  console.log = (...a) => { hubLog.push(a.join(' ')); origLog(...a); };

  const ramp = await runCase('ramping', ['--metadata-ms', '4000'], hubLog);
  console.log = origLog;
  record('a copy whose swarm is handing over pieces is not abandoned when the warm budget expires',
    Boolean(ramp.out && ramp.out.fileId != null),
    `prepare answered ${ramp.out && ramp.out.error ? ramp.out.error : 'fileId=' + ramp.out.fileId} in ${ramp.ms}ms`);
  record('the extension is said out loud, with the counters that earned it',
    /GATEWAY WARM EXTEND .*by=10000/.test(hubLog.join('\n')),
    hubLog.filter((l) => /WARM (EXTEND|NO PEERS|SILENT)/.test(l)).join(' | ') || 'no extension line logged');

  const dead = await runCase('dead swarm', ['--metadata-ms', '4000', '--no-swarm']);
  record('a swarm that never starts handing pieces over still fails fast',
    !dead.out || dead.out.fileId == null,
    `prepare answered ${dead.out && dead.out.error ? dead.out.error + ' kind=' + dead.out.kind : 'fileId=' + (dead.out && dead.out.fileId)} in ${dead.ms}ms`);
  record('the fast failure did not buy itself an extension',
    !/GATEWAY WARM EXTEND/.test(dead.all),
    `second case ran ${dead.ms}ms with budget 1500ms and extend 10000ms`);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} warm-extension checks passed`);
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => { console.error('warm-extension gate crashed:', e); process.exitCode = 1; });
