// Playtest sweep on the 2GB-proxy AVD: launch each game through the QA direct-play hook,
// then judge it like a person would — did the stage mount (carve log), is there a canvas,
// does the page actually run frames, and does remote input move pixels.
import { execSync } from 'node:child_process';
import { acquire, peek } from './bench-lock.mjs';
import { requireDevice } from './tv-device.mjs';

const DEV = process.env.DEV || 'emulator-5558';

// The device this run is about to measure has to be attached, or there is no report to give.
// See scripts/tv-device.mjs: a bench run that prints a table of "unknown" rows against a
// television nobody switched on is a claim about a screen that was never touched.
requireDevice(DEV, { adb: process.env.ADB || 'adb', who: 'tvsweep' });
const PKG = 'com.scenix.tv';
const adb = (c) => { try { return execSync(`adb -s ${DEV} shell ${c}`, { encoding: 'utf8' }).trim(); } catch (e) { return String(e.stdout || '').trim(); } };
const sleep = (ms) => new Atomics.wait(Atomics.sharedMemory ? new Int32Array(new SharedArrayBuffer(4)) : new Int32Array(1), 0, 0, ms) && new Promise(() => {});
const wait = (ms) => { try { execSync(`sleep ${ms / 1000}`); } catch (e) {} };

const CANDIDATES = JSON.parse(execSync('cat /tmp/tvcands.json', { encoding: 'utf8' }));

// The serial these scripts drive is claimed through the same lock the runner schedules off, so a playtest
// sweep and a device proof cannot sit on one emulator without naming each other first. Presence is printed
// before waiting, because otherwise a script that politely queues behind a peer looks like a hung one.
const benchWaitMs = Number(process.env.SCENIX_BENCH_WAIT_MS || 120_000);
(() => {
  const b = peek(DEV);
  if (!b.free && b.holder) {
    const h = b.holder;
    console.log(`bench ${DEV}: ${b.stale ? 'an abandoned lock from' : 'held by'} pid ${h.pid ?? '?'} ` +
      `on ${h.host ?? '?'} as "${h.label ?? '?'}" — waiting up to ${benchWaitMs}ms (SCENIX_BENCH_WAIT_MS)`);
  }
})();
const bench = acquire(DEV, { label: 'tvsweep', waitMs: benchWaitMs });
if (bench.waitedMs > 0 || bench.note) console.log(`bench ${DEV}: waited ${bench.waitedMs}ms${bench.note ? ' — ' + bench.note : ''}`);

let tornDown = false;
function leaveDeviceAsFound() {
  if (tornDown) return;
  tornDown = true;
  // The forward is part of what was borrowed. Left behind, the next harness finds host tcp:9224 pointed at a
  // socket for a device pid that no longer exists, and debugs its own player for a mapping someone else made.
  try { execSync(`adb -s ${DEV} forward --remove tcp:9224`, { stdio: 'ignore' }); } catch (e) {}
  // Release last, so a peer never sees a free serial whose forward is still live.
  try { bench.handle && bench.handle.release(); } catch (e) {}
}
process.on('exit', leaveDeviceAsFound);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { leaveDeviceAsFound(); process.exit(143); });

function carveVerdict() {
  const log = adb(`logcat -d -s ScenixGame`);
  if (/never started/.test(log)) return 'never-started';
  const err = log.match(/loaderror (\S+) (\S+)/);
  if (err) return 'loaderror ' + err[2];
  return /res="carved"/.test(log) ? 'carved' : (/res="none"/.test(log) ? 'no-canvas' : 'unknown');
}

async function pageProbe() {
  const pid = adb(`pidof ${PKG}`);
  if (!pid) return { canvas: false, frames: 0, err: 'dead' };
  try { execSync(`adb -s ${DEV} forward tcp:9224 localabstract:webview_devtools_remote_${pid}`, { stdio: 'ignore' }); } catch (e) {}
  // Registered only once the mapping exists, and with the real abstract name, so a reader of the lock can see
  // which device socket this run would have left dangling.
  if (bench.handle) bench.handle.noteForward('tcp:9224', `localabstract:webview_devtools_remote_${pid}`);
  let targets;
  try { targets = await (await fetch('http://127.0.0.1:9224/json')).json(); } catch (e) { return { canvas: '', frames: 0, dom: 0, err: 'cdp:' + e.code }; }
  const page = targets.find((t) => t.type === 'page');
  if (!page) return { canvas: '', frames: 0, dom: 0, err: 'no-target' };
  try {
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; setTimeout(() => rej(new Error('ws-timeout')), 8000); });
  let id = 0; const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const ev = (expression, awaitP = false) => {
    const p = new Promise((res) => {
      const n = ++id;
      pending.set(n, (m) => res(m.result?.result?.value));
      ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: awaitP } }));
    });
    return Promise.race([p, new Promise((r) => setTimeout(() => r('<timeout>'), 7000))]);
  };
  const out = {};
  out.canvas = await ev(`(function(){var c=[...document.querySelectorAll('canvas')].filter(x=>x.width>50&&x.height>50);return c.length?c.map(x=>x.width+'x'+x.height).join(' ; '):''})()`);
  out.frames = await ev(`new Promise(function(r){var n=0;(function f(){if(++n<25)requestAnimationFrame(f);else r(n)})()})`, true);
  out.text = await ev(`document.body?document.body.innerText.slice(0,120):''`);
  out.dom = await ev(`(document.body?[...document.body.querySelectorAll('button,[onclick],[role=button]')].length:0)+'|'+(document.body?document.body.innerText.length:0)`);
  ws.close();
  return out;
  } catch (e) { return { canvas: '', frames: 0, dom: '', err: 'probe:' + (e.message || e) }; }
}

function shotHash() {
  try {
    adb('screencap -p /sdcard/s.png');
    execSync(`adb -s ${DEV} pull /sdcard/s.png /tmp/s.png`, { stdio: 'ignore' });
    return execSync('md5 -q /tmp/s.png', { encoding: 'utf8' }).trim();
  } catch (e) { return ''; }
}

(async () => {
  const results = [];
  for (const g of CANDIDATES) {
    adb(`logcat -c`);
    adb(`am force-stop ${PKG}`);
    wait(800);
    adb(`am start -n ${PKG}/com.scenix.tv.MainActivity --es qa_url "${g.playUrl}" --es qa_title "${g.title.replace(/"/g, '')}"`);
    wait(30000);
    let verdict = carveVerdict();
    let probe = { canvas: '', frames: 0, dom: '' };
    try { probe = await pageProbe(); } catch (e) {}
    // even when the carve never reported a canvas, probe anyway: DOM games (idlers, card
    // games) mount fine without one, and the frame counter + text tell them apart from dead pages
    adb('input keyevent 21'); adb('input keyevent 21'); adb('input keyevent 22');
    adb('input keyevent 19'); adb('input keyevent 23');
    wait(4000);
    const h1 = shotHash();
    adb('input keyevent 23'); adb('input keyevent 23');
    wait(5000);
    const h2 = shotHash();
    probe.changing = h1 !== h2;
    const row = { title: g.title, id: g.id, verdict, canvas: probe.canvas, frames: probe.frames, dom: probe.dom, changing: !!probe.changing, err: probe.err || '', url: g.playUrl };
    results.push(row);
    console.log(JSON.stringify(row));
    adb(`input keyevent 4`); wait(700); adb(`input keyevent 4`); wait(1200);
  }
  execSync('cat > /tmp/tvsweep.json <<EOF\n' + JSON.stringify(results, null, 1) + '\nEOF');
  process.exit(0);
})();
