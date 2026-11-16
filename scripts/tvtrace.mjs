#!/usr/bin/env node
/*
 * scripts/tvtrace.mjs — price the time a frame listener cannot see.
 *
 * FrameMetrics reports UNKNOWN_DELAY_DURATION and says nothing else: a 600 ms delay proves the main thread was
 * busy or blocked EARLIER in the cycle, not what it was doing there. gfxinfo agrees when the buckets don't add
 * up (Skipped 35 frames! ≈ 583 ms during which no frame existed). The only instrument that answers "computing
 * or waiting, and inside which call" is the kernel/user slice trace the platform already carries, so this wraps
 * a capture around one scripted screen entry and reads it back as text — no protobuf, no host-side Perfetto UI,
 * because a 370 MB install on the launch panel costs ~9.5 minutes and a trace costs one run.
 *
 *   ADB=/opt/homebrew/bin/adb DEV=192.168.0.45:5555 HUB_URL=http://192.168.0.177:8791 \
 *     node scripts/tvtrace.mjs --screen settings            # Browse -> Settings, traced
 *   node scripts/tvtrace.mjs --screen settings --key KEYCODE_DPAD_DOWN   # drive with another key instead
 *   node scripts/tvtrace.mjs --raw /tmp/atrace.log                      # analyse a capture you already have
 *
 * What it prints: for the app's main thread inside the entry window — the longest named slices, and whether the
 * thread was ON cpu (computing) or OFF cpu in each gap, with the state it left the cpu in (R = runnable and
 * waiting for a core, S = sleeping on I/O, binder or a lock). That split is what tells a deferral experiment
 * whether to move work off the frame or remove it entirely.
 */
'use strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { requireDevice } from './tv-device.mjs';

const DEV = process.env.DEV || 'emulator-5554';
const PKG = process.env.PKG || 'com.scenix.tv.debug';
const HUB = process.env.HUB_URL || 'http://10.0.2.2:8791';
const ADB = process.env.ADB || 'adb';

// The device this run is about to measure has to be attached, or there is no report to give.
// See scripts/tv-device.mjs: a bench run that prints a table of "unknown" rows against a
// television nobody switched on is a claim about a screen that was never touched.
requireDevice(DEV, { adb: ADB, who: 'tvtrace' });
const flag = (n, d) => { const i = process.argv.indexOf('--' + n); return i >= 0 ? process.argv[i + 1] : d; };
const RAW = flag('raw');                       // analyse an existing capture instead of taking one
const OUT = flag('out', '/tmp/tvtrace.log');   // a fixed path silently destroyed the launch-panel dump when an
                                               // emulator run followed it, and the panel costs ten minutes per
                                               // attempt — every capture needs its own file to be re-analysable
const SCREEN = flag('screen', 'settings');     // which entry to drive: settings | home | detail
const DRIVE_KEY = flag('key', 'KEYCODE_DPAD_CENTER');
// No `app` category: this launch panel runs Android 11, whose atrace has no such category, and asking for one
// aborts the whole start (`error: unknown tracing category "app"`) so the stop returns 0 kB. What carries an
// application's own Trace.beginSection names here is `-a <pkg>` in the start line instead.
const CATS = flag('cats', 'sched gfx view input freq idle');

const run = (...a) => (spawnSync(ADB, ['-s', DEV, ...a], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).stdout || '');
const sleep = (ms) => spawnSync('/bin/sleep', [(ms / 1000).toFixed(3)]);
const key = (k, settle = 260) => { run('shell', 'input', 'keyevent', k); sleep(settle); };
const pidOf = () => parseInt((run('shell', `pidof ${PKG}`) || '').trim().split(/\s+/)[0] || '0', 10);

/* ------------------------------------------------------------ capture ---- */
function capture() {
  run('shell', 'setprop debug.scenix.perf 1');
  // Span reporting budget: on an emulator individual rows cost ~1ms, so the app's own names stay silent unless the
  // threshold is lowered. Only panel-scale builds show them at the default 16ms.
  const spanMs = flag('ms', '');
  if (spanMs) run('shell', `setprop debug.scenix.perf.ms ${spanMs}`);
  run('shell', 'am', 'force-stop', PKG); sleep(800);
  run('shell', 'am', 'start', '-n', `${PKG}/com.scenix.tv.MainActivity`, '--es', 'hub_url', HUB);
  sleep(8000);
  key('KEYCODE_DPAD_CENTER');                  // profile gate
  sleep(5000);
  if (SCREEN === 'settings') {
    for (let i = 0; i < 6; i++) {              // climb to the nav bar before walking sideways
      const d = run('exec-out', 'uiautomator dump /sdcard/x.xml >/dev/null 2>&1; cat /sdcard/x.xml');
      if (/home|movies|series|games|live|search|setting/i.test((d.match(/content-desc="([^"]*)"[^>]*focused="true"/) || [])[1] || '')) break;
      key('KEYCODE_DPAD_UP', 300);
    }
    for (let i = 0; i < 12; i++) {
      const d = run('exec-out', 'uiautomator dump /sdcard/x.xml >/dev/null 2>&1; cat /sdcard/x.xml');
      if (/setting/i.test((d.match(/content-desc="([^"]*)"[^>]*focused="true"/) || [])[1] || '')) break;
      key('KEYCODE_DPAD_RIGHT', 240);
    }
  }
  const pid = pidOf();
  if (!pid) { console.log('app is not running — cannot trace it'); process.exit(2); }
  // 32 MB of kernel buffer is refused here with `error writing to /sys/kernel/tracing/buffer_size_kb: Out of
  // memory (12)`, and a session left open by an earlier run makes even 8 MB refuse to start: close one before
  // opening one.
  run('shell', 'atrace --async_stop >/dev/null 2>&1');
  run('shell', `atrace --async_start -b 8192 -a ${PKG} ${CATS}`);   // -a names the process whose app slices to keep
  sleep(600);
  const t0 = Date.now();
  key(DRIVE_KEY, 3000);                        // the entry being priced
  for (let i = 0; i < 4; i++) key('KEYCODE_DPAD_DOWN', 420);
  const wallMs = Date.now() - t0;
  // No -z — that gzips the dump, which is why an 87 kB-looking capture parsed as 0 slices.
  const log = run('shell', 'atrace --async_stop');
  writeFileSync(OUT, log);
  for (const pr of ['debug.scenix.perf', 'debug.scenix.perf.ms']) run('shell', `setprop ${pr} ""`);
  console.log(`captured ${(log.length / 1024).toFixed(0)} kB of atrace for pid ${pid} over a ${wallMs} ms entry -> ${OUT}`);
  return { log, pid };
}

/* ------------------------------------------------------------- parsing ---- */
// atrace emits two things that matter: user-space slices as `tracing_mark_write: B|pid|name` closed by `E|pid`
// (the timestamp lives on the ftrace line, not in the mark), and the kernel
// sched_switch stream. Pairing them answers "which named call was on the cpu, and was the thread waiting".
function analyse(log, pid) {
  const lines = log.split('\n');
  const slices = [];
  const open = new Map();                 // tid -> stack of { name, at }
  const switches = [];
  // Timestamps come from the ftrace line itself, not from any value embedded in a mark: the two clocks in an
  // atrace dump are different domains, and pairing B with E by stream position keeps every duration on one base.
  // ftrace stamps are SECONDS, so the multiply is by 1e9 to get ns; every duration printed below divides by 1e6.
  const tsOf = (line) => { const m = line.match(/(\d{6,}\.\d+):/); return m ? parseFloat(m[1]) * 1e9 : null; };
  // The pid inside `B|pid|name` is the PROCESS, so a RenderThread slice looks like a main-thread slice unless the
  // thread id is taken from the line header (`comm-<tid>  ( <tgid>)`). Pairing across threads turned tonight's
  // first parse into 52 slices that all measured under 0.05 ms, because each close popped another thread's open.
  const thOf = (line) => { const m = line.match(/-(\d+)\s+\(\s*(\d+)\)/); return m ? { tid: +m[1], tgid: +m[2] } : null; };
  for (const line of lines) {
    // E lines carry no name (`E|pid`), so the name group has to be optional or every close is invisible.
    const mark = line.match(/tracing_mark_write:\s*([BEC])\|(\d+)(?:\|([^|]*))?$/);
    if (mark) {
      if (+mark[2] !== pid) continue;
      const at = tsOf(line), th = thOf(line);
      if (at === null || !th || th.tgid !== pid) continue;
      if (mark[1] === 'B') {
        if (!open.has(th.tid)) open.set(th.tid, []);
        open.get(th.tid).push({ name: mark[3] || '(unnamed)', at });
      } else if (mark[1] === 'E') {
        const st = open.get(th.tid);
        if (st && st.length) {
          const top = st.pop();
          slices.push({ name: top.name, tid: th.tid, start: top.at, dur: at - top.at });
        }
      }
      continue;
    }
    const sw = line.match(/sched_switch: prev_comm=(\S+).*?prev_pid=(\d+) prev_prio(?:rity)?=(-?\d+) prev_state=(\w) ==> next_comm=(\S+).*?next_pid=(\d+)/);
    if (sw) {
      const at = tsOf(line);
      if (at === null) continue;
      // Group order is (prev_comm, prev_pid, prev_prio, prev_state, next_comm, next_pid): reading the state
      // from group 5 made every off-cpu row carry a thread name and no exit state at all.
      if (+sw[2] === pid) switches.push({ kind: 'off', at, state: sw[4], comm: sw[1] });
      if (+sw[6] === pid) switches.push({ kind: 'on', at, comm: sw[5] });
    }
  }
  return { slices, switches };
}

const shot = RAW ? { log: readFileSync(RAW, 'utf8'), pid: parseInt(flag('pid', '0'), 10) } : capture();
const target = shot.pid || parseInt(flag('pid', '0'), 10);
const { slices, switches } = analyse(shot.log, target);

console.log(`\nmain-thread slices for pid ${target}: ${slices.length} named, ${switches.length} sched transitions`);
for (const s of slices.filter(s => s.tid === target).sort((a, b) => b.dur - a.dur).slice(0, 14)) {
  console.log(`  ${(s.dur / 1e6).toFixed(1).padStart(7)}ms  ${s.name}`);
}
// A ranked list of single slices answers "what was the worst frame"; it does not answer "where did the entry
// budget go", because inflation, resource loads and row binding each arrive as dozens of small slices. --totals
// sums them per name, which is what an owner needs to decide where to cut.
if (process.argv.includes('--totals')) {   // presence test: flag() returns argv[i+1], undefined for a trailing switch
  const byName = new Map();
  for (const s of slices) if (s.tid === target) byName.set(s.name, (byName.get(s.name) || 0) + s.dur);
  console.log('\nmain-thread ms summed per slice NAME over the whole window:');
  for (const [n, d] of [...byName].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
    console.log(`  ${(d / 1e6).toFixed(1).padStart(8)}ms  ${n}`);
  }
}
const other = new Map();
for (const s of slices.filter(s => s.tid !== target)) other.set(s.name, (other.get(s.name) || 0) + s.dur);
const rows = [...other].sort((a, b) => b[1] - a[1]).slice(0, 6);
if (rows.length) {
  console.log(`other threads in the same process (RenderThread work is billed by the frame listener, not here):`);
  for (const [n, d] of rows) console.log(`  ${(d / 1e6).toFixed(1).padStart(7)}ms  ${n}`);
}

// A ranked list of durations says which pass was expensive; it does not say what the program was doing when the
// pass ran. --context expands the largest non-wrapper main-thread slice into everything that started inside it, so
// `measure 210.7 ms` can be tied to the construction that made the hierarchy expensive instead of left as a bucket.
if (process.argv.includes('--context')) {
  const mine = slices.filter((x) => x.tid === target && !/^Choreographer#doFrame/.test(x.name)).sort((a, b) => b.dur - a.dur);
  for (const b of mine.slice(0, 3)) {
    console.log(`\n${b.name} ${(b.dur / 1e6).toFixed(1)}ms — main-thread slices starting inside it:`);
    const inside = slices.filter((x) => x.tid === target && x.start >= b.start && x.start <= b.start + b.dur && x !== b)
      .sort((a, c) => a.start - c.start).slice(0, 25);
    if (!inside.length) console.log('  (nothing else opened inside: the cost is this pass itself, not a child of it)');
    for (const x of inside) console.log(`  +${((x.start - b.start) / 1e6).toFixed(1).padStart(7)}ms ${(x.dur / 1e6).toFixed(1).padStart(7)}ms  ${x.name}`);
    const gapBefore = switches.filter((w) => w.kind === 'off' && w.at >= b.start && w.at <= b.start + b.dur);
    if (gapBefore.length) console.log(`  (${gapBefore.length} times the thread left the cpu during it)`);
  }
}

// Was the thread computing or waiting? Attribute each off-cpu stretch to the state it left the cpu in.
const byState = new Map();
for (let i = 0; i < switches.length; i++) {
  if (switches[i].kind !== 'off') continue;
  const nextOn = switches.slice(i + 1).find((x) => x.kind === 'on');
  if (!nextOn) continue;
  const ms = (nextOn.at - switches[i].at) / 1e6;
  const st = switches[i].state;
  const cur = byState.get(st) || { ms: 0, n: 0, worst: 0 };
  cur.ms += ms; cur.n++; cur.worst = Math.max(cur.worst, ms);
  byState.set(st, cur);
}
console.log('\noff-cpu time by exit state (S = sleeping on I/O, binder or a lock; D = uninterruptible disk;' +
  ' R = runnable but no core; X = exiting):');
for (const [st, v] of [...byState.entries()].sort((a, b) => b[1].ms - a[1].ms)) {
  console.log(`  ${st}  total ${v.ms.toFixed(0).padStart(6)}ms over ${String(v.n).padStart(4)} switches, longest single ${v.worst.toFixed(1)}ms`);
}
const totalOn = (() => {
  let on = null, sum = 0;
  for (const s of switches) { if (s.kind === 'on') on = s.at; else if (on !== null) { sum += s.at - on; on = null; } }
  return sum / 1e6;
})();
console.log(`\non-cpu total for the main thread: ${totalOn.toFixed(0)}ms  — compare against the ${'delay'} the frame listener reported`);
