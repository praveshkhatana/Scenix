#!/usr/bin/env node
/*
 * scripts/test-all.mjs — one entry point for every gate that can run without a screen attached.
 *
 * Nothing here is a framework. The repository already had ~33 self-checks written in plain Node with
 * `node:assert`; what it did not have was a way to answer "did all of them pass?" in one command, or a
 * CI job that asks. This is that command. It discovers checks by naming convention instead of keeping a
 * list that rots:
 *
 *   scripts/check-*.mjs|cjs|js     every gate in the repo's own shape
 *   hub/test/*.{mjs,cjs,js}        server-bound tests that boot the hub on a spare port
 *   (a leading `_` in hub/test is a helper, not a test)
 *
 * Adding a check means naming it that way. There is nothing to register here, and that is deliberate:
 * a checklist someone has to remember to update is a checklist that silently stops covering anything.
 *
 *   node scripts/test-all.mjs --quick    sub-second gates only, for a pre-commit hook
 *   node scripts/test-all.mjs --full     quick + the slow headless gates (what CI runs)
 *   node scripts/test-all.mjs --only check-stall,play-decision-ladder
 *   node scripts/test-all.mjs --list     print the tiers and the skip list, run nothing
 *
 * Anything that needs an emulator (`adb`), a browser (headless Chrome over CDP) or somebody's real
 * household hub is skipped — never silently: every skip is a line in SKIPPED below with the reason, and
 * the reasons are printed at the end of every run. `--only` runs any of them anyway, on purpose.
 *
 * Exits non-zero when anything failed, and reprints the failed names so a human reading the top of a
 * CI log does not have to scroll. Node built-ins only, like everything else in this repo.
 */

import { spawn, spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { announcePresence, contention, adbTouchingScripts } from './bench-lock.mjs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);

// ----------------------------------------------------------------------------- what runs, and what does not
//
// Two decisions live here rather than in a growing list of names, because they are policy decisions and
// should read like ones: what is too slow for a pre-commit hook, and what cannot run headless at all.

/** Headless but more than a couple of seconds: excluded from --quick, included in --full. */
// Tier membership is a measurement, not a feeling. play-decision-ladder.mjs was filed here at "~20 s", and that label
// is what kept a 4/4 red out of every --quick sweep on this box tonight. Re-measured green at 1.03-1.20 s solo (the
// fixture is a 300 KB local file and the cold-open phase waits on response headers, not on a clock), so it runs in
// --quick now. If it drifts back toward tens of seconds, re-file it with the measured number rather than a guess.
const SLOW = new Map([
  ['check-play-startup-cost.js', '~9 s: it waits out a deliberately slow fake engine to price one cold Play press.'],
  ['check-cold-copy-wait.js', '~4 s: the warming/blacklist clock has to actually pass for the answer to mean anything.'],
  ['addon-url-validation.mjs', '~15 s: same isolated-hub boot, then 21 hostile installs plus the media-root probes.'],
  // Measured alone on a 16-core Mac at 244 s, not under load: this gate drives two engine processes end to
  // end and waits out their own restart clocks. Out of --quick on purpose; watch it in --full, where it is
  // close to the 300 s per-gate timeout when other gates are competing for CPU.
  ['check-gateway-seam.mjs', '~25-90 s cold: three hubs plus scripts/fake-torrent-engine.mjs, plus the auto-spawn supervision path.'],
  // Measured alone at 72-74 s on a loaded box: four Play presses over a fixture engine serving ~1 Mbps, and each
  // measurement window the hub takes is ~4 s by design. The gate's subject is a *decision* about spending those
  // windows, so it cannot be shortened without stopping meaning anything.
  ['play-rate-memo.mjs', '~76-85 s measured: presses a deliberately slow gateway copy five times to watch the rate memo steer, then be dropped by a forced re-prepare.'],
]);

/**
 * Gates that need longer than the tier default before they are killed. A timeout reports as TIMEOUT with only
 * partial output, which hides what the gate was asserting, so a gate whose clocks are legitimately long gets
 * its own number rather than a raised global cap.
 */
const LIMITS = new Map([
  // check-builtin-engine.mjs spawns the real engine and waits out restart/resume clocks: measured 244 s alone
  // and 285 s inside a 6-job --full run on a 16-core Mac — 15 s under the 300 s default. It is opt-in now
  // (LIVE_SWARM), but when somebody does run it the red must name the assertion, not read as "TIMEOUT".
  ['check-builtin-engine.mjs', 600_000],
]);

/** Environment a gate needs set explicitly so CI drives the same code path a developer does. */
const GATE_ENV = new Map([
  // GATEWAY defaults to auto now; naming it anyway means a future default change cannot quietly turn the
  // spawned-engine half of the seam check off in CI.
  ['check-gateway-seam.mjs', { GS_GATEWAY: 'auto' }],
]);

/**
 * Gates that judge an absolute wall-clock number are run last, one at a time, with nothing else on the box.
 * This is not a speed concession: a bar like "a copy the viewer already opened answers Play in under two
 * seconds" measures the laptop's contention as much as the product, and qa-runner measured the same assertion
 * at 1537 ms on an idle machine and 3940-5020 ms once other gates shared it. Loosening the bar would mute a
 * real felt failure; giving it a quiet machine keeps the bar exactly where it is. Listed gates still run in
 * full, still fail the run, and their output says they ran alone — so a red on an isolated gate is a real
 * regression, never a scheduling accident.
 */
const ISOLATED = new Set([
  'check-gateway-seam.mjs',
  // Same shape of measurement, less visible: liveness intervals judged against an absolute clock, and it
  // hardcodes :8431 (scripts/check-seat-liveness.mjs:202), so a neighbour on the port is an EADDRINUSE red
  // that looks like a product failure.
  'check-seat-liveness.mjs',
  // It boots its own hub and presses Play until three seats appear, and what it judges is which seat won -
  // under load the shelf fetch misses the catalog budget on a press, the walk answers `warming`, and the
  // gate spends its whole ceiling retrying instead of judging. Measured: 20 s alone, over the 60 s quick cap
  // beside four other hubs. Its port (:8433) is overridable with SEATLANG_HUB_PORT for exactly this reason.
  'check-seat-language-ranking.mjs',
]);

/** Not runnable on a machine with no TV, no browser or no household hub. Skipped with the reason printed. */
const SKIPPED = new Map([
  ['check-adult-playback.js', {
    reason: 'Needs a running household hub with real catalogues (default http://127.0.0.1:8788): it presses Play on adult shelves, which no fixture reproduces.',
    // Set TEST_HUB_URL and --full will drive that hub instead; the check already takes the flag.
    needsEnv: 'TEST_HUB_URL',
    args: (env) => ['--hub', env.TEST_HUB_URL],
  }],
  ['check-builtin-engine.mjs', {
    reason: 'Real swarms, not fixtures: two Debian magnets resolved over BEP 9, first byte inside TTFB_BUDGET_MS, ' +
      'sequential order near the play head, a mid-file seek on a 350 MB image, then SIGTERM flushing resume state. ' +
      'Measurably ~244 s here, and its numbers depend on peers answering right now — zero reachable peers reads ' +
      'identically to a broken engine. LIVE_SWARM=1 runs it anyway; unreachable is reported as not run, never as passed. ' +
      'The offline half (check-builtin-engine-offline.mjs, 76 assertions over a hand-driven Swarm tick with no sockets) ' +
      'stays in --quick, so engine logic is still gated per PR.',
    tierLabel: 'live-swarm', // neither quick nor full: it belongs to the release checklist
    needsEnv: 'LIVE_SWARM',
  }],
  ['check-web-parity.mjs', {
    reason: 'Needs headless Chrome over CDP (:9343) plus a test hub on :8793 — no browser exists on a CI runner that has not installed one. ' +
      'WEB_PARITY=1 runs the quick subset (10 probes, ~30 s); the whole matrix is 76 probes (~3 min).',
    needsDeviceLike: true,
    tierLabel: 'browser-or-device', // not live-hub: the thing it waits for is Chrome, not someone's household hub
    // Opt-in: WEB_PARITY=1 makes it run, strict, in whichever tier was asked for. The full matrix is the
    // documented manual command below, not something --quick should spend three minutes on.
    needsEnv: 'WEB_PARITY',
    args: () => ['--no-hub', '--themes', 'scenix-dark,scenix-glass', '--views', '390x844'],
  }],
  ['check-web-dpad-walk.mjs', {
    reason: 'Drives headless Chrome over CDP like check-web-parity.mjs — every probe asks a page to take a key and report focus. ' +
      'qa-runner caught it exiting red inside --full with one line (`walk broke: Runtime.evaluate timed out`) while passing 17/17 solo: ' +
      'that is six harnesses plus Chrome competing for clocks, not a broken focus ring, and a quick-tier gate that fails under load makes ' +
      'a green branch look broken. web-parity raised the page-evaluate budget to 90s (SCENIX_CDP_EVAL_MS) and measured 17/17 with a hub ' +
      'being hammered, which closes the dishonest-timeout half; this entry takes the gate out of default parallelism so the remaining ' +
      'half cannot redden a run by accident. WEB_PARITY=1 runs it strict, next to the matrix.',
    needsDeviceLike: true,
    tierLabel: 'browser-or-device', // the thing it waits for is Chrome, not someone's household hub
    needsEnv: 'WEB_PARITY',
  }],
]);

// Device gates are named here so `--list` states them out loud even though they are not discovered by
// convention: scripts/tvsweep.mjs, scripts/tvsweep-full.mjs and scripts/tvjank.mjs all drive `adb`.
const DEVICE_GATES = [
  ['tvsweep.mjs', 'Playtests game titles one by one on an attached AVD (`adb -s emulator-5558`).'],
  ['tvsweep-full.mjs', 'The full catalogue sweep against an attached device, with resumable receipts.'],
  ['tvjank.mjs', 'Frame-timing probe against a connected device.'],
  // Named here so `--list` says they exist; both drive `adb` and neither can run on a machine with no screen.
  ['tvparity.mjs', 'Compares the planned-overlay shelf against the eager one on a device: same visible labels, fewer mounted views.'],
  ['tvtrace.mjs', 'Plain-atrace capture and reader for one driven entry; names main-thread slices and separates RenderThread.'],
];

/**
 * Gates that are knowingly red, run anyway, and reported as XFAIL instead of counted against the suite.
 * This is the difference between a suite people trust and a suite people mute: the failure is printed with
 * its owner and the finding it belongs to, so nobody has to remember why the run is red — and the entry
 * says exactly which assertions may fail, so a NEW failure in the same gate is still a real failure. When
 * one of these flips green the entry is deleted and the gate becomes strict; that deletion is what closes
 * the finding.
 *
 *   expectedFail: [...]  only these labelled failures are tolerated
 *   expectedFail: null   the whole gate is quarantined (it is being built; anything red is expected)
 */
const QUARANTINE = new Map([
  // check-gateway-seam.mjs was quarantined here for R7/R8/R11, then for R14 and R16. All of them closed —
  // `GS_GATEWAY=auto node scripts/check-gateway-seam.mjs` reports 24/24 green end to end — so it now runs
  // strict in --full, engine-dialect detection (29ee7c5) and the hub/standalone parity block included. If
  // any of those goes red later it is a regression, not load. Its GS_GATEWAY=auto moved to GATE_ENV below;
  // what the fixture still does not prove is written up in docs/testing.md (finding R18: cached add-on
  // copies with no live peers stall at 503 warming on a real title).
  // check-web-parity.mjs was quarantined here while the matrix sat at 8/73 probes (finding G5). It reached
  // 76/76 and shipped in 3d3539d, so it is not a known-red gate any more — it is a gate that cannot run
  // headless. Those are different statements, and the runner distinguishes them: quarantine means "red, and
  // here is who owns making it green"; a tier label plus an opt-in variable means "green, and here is how to
  // ask for a browser". It now sits in SKIPPED as browser-or-device with WEB_PARITY=1, and runs strict when
  // opted in (measured PASS 30.15s on the quick subset).
  // check-no-personal-identity.mjs was quarantined when it was wired (one label, the personal GitHub Pages
  // add-on default at LocalHub.kt:109) and went green within five minutes of stream-handoff's edit. The
  // entry was deleted on the spot, which is the whole point: it now runs strict in --quick.
]);

/** Labelled failures this gate printed, whatever shape the gate reports them in. */
function failLabels(output) {
  const labels = new Set();
  const lines = String(output).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let match = /^FAIL\s+(.+?)(?:\s+[—-]\s+.*)?$/.exec(line);
    if (match) { labels.add(match[1].trim()); continue; }
    match = /^failed:\s*(.+)$/i.exec(line);
    if (match) {
      for (const part of match[1].split('|')) if (part.trim()) labels.add(part.trim());
      continue;
    }
    // The other house style in this repo: a header ending in "failed:" and then indented findings, e.g.
    // scripts/check-no-personal-identity.mjs. Without this the gate looks like it failed with no reason,
    // which is exactly how a quarantine entry loses its ability to tell red-from-owner apart from red-new.
    if (!/fail(?:ed)?\s*:?\s*$/i.test(line.trim())) continue;
    const indent = /^\s*/.exec(line)[0].length;
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue;
      if (/^\s*/.exec(lines[j])[0].length <= indent) break;
      labels.add(lines[j].replace(/^\s+[-*]\s*/, '').trim());
    }
  }
  return [...labels];
}

function tolerate(quarantine, labels) {
  if (!quarantine) return false;
  if (quarantine.expectedFail === null) return true;
  if (!Array.isArray(quarantine.expectedFail) || !labels.length) return false;
  const expected = quarantine.expectedFail.map((text) => text.toLowerCase());
  return labels.every((label) => {
    const got = label.toLowerCase();
    return expected.some((want) => got === want || got.includes(want) || want.includes(got));
  });
}

/** Trace helper: shows what a hub-booting gate was actually handed. */
function mergedGsGateway(env) { return env.GS_GATEWAY || '(unset)'; }

/** Directories scanned for gates, and the naming rule each one honours. */
const SOURCES = [
  { dir: 'scripts', pattern: /^check-[A-Za-z0-9._-]+\.(?:mjs|cjs|js)$/ },
  { dir: 'hub/test', pattern: /^(?![_-])[A-Za-z0-9._-]+\.(?:mjs|cjs|js)$/ },
];

function discover() {
  const found = [];
  for (const source of SOURCES) {
    let names = [];
    try {
      names = readdirSync(path.join(ROOT, source.dir));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      continue; // a branch without hub/test yet is not an error
    }
    for (const name of names.sort()) {
      if (!source.pattern.test(name)) continue;
      const file = path.join(source.dir, name);
      found.push({ name, file, tier: tierOf(name) });
    }
  }
  return found;
}

function tierOf(name) {
  const quarantine = QUARANTINE.get(name);
  if (quarantine && quarantine.tier) return quarantine.tier;
  const skip = SKIPPED.get(name);
  // A gate may be skipped because it needs a device, a browser or somebody's running hub. needsEnv alone does
  // not say which, so gates state their own label; it is what --list prints and what the tier filters match on.
  if (skip) return typeof skip === 'string' ? 'skipped' : (skip.tierLabel || (skip.needsEnv ? 'live-hub' : 'browser-or-device'));
  if (SLOW.has(name)) return 'slow';
  return 'quick';
}

/** Why this gate is not running, in one line — used by --list and by the end-of-run summary. */
function whyNot(name) {
  const entry = SKIPPED.get(name) || SLOW.get(name);
  if (entry) return typeof entry === 'object' ? entry.reason : entry;
  const q = QUARANTINE.get(name);
  if (q && q.tier === 'slow') return `${q.note || 'slow gate'} — runs with --full, never with --quick.`;
  return 'not selected';
}

// ----------------------------------------------------------------------------- arguments
const sourceish = (source) => `${source.dir}/${source.pattern.source}`;
const flagValue = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
};

if (has('-h') || has('--help')) {
  console.log(`usage: node scripts/test-all.mjs [--quick | --full] [--only NAME[,NAME]] [--list]
                 [--jobs N] [--timeout MS]

discovered from: ${SOURCES.map((s) => `${sourceish(s)}`).join(', ')}

  --quick   instant gates only (pre-commit; keeps the whole run under a few seconds)
  --full    quick + slow headless gates (what CI runs on every pull request)
  --only    run exactly these gates by name or substring, ignoring tiers and skips
  --list    show what would run, what is skipped and why
`);
  process.exit(0);
}

// --only may be repeated and/or comma separated: `--only check-stall --only play-decision-ladder,x`.
const only = argv.flatMap((value, i) => {
  if (value === '--only') return String(argv[i + 1] || '').split(',');
  if (value.startsWith('--only=')) return value.slice('--only='.length).split(',');
  return [];
}).map((name) => name.trim()).filter(Boolean);
const listOnly = has('--list');
const quick = has('--quick');
const full = has('--full') || (!quick && only.length === 0); // default is the CI set
const jobs = Math.max(1, Math.min(16, Number(flagValue('--jobs')) || Math.max(2, os.cpus().length - 1)));
const defaultTimeout = quick ? 60_000 : 300_000;
const timeoutOverride = Number(flagValue('--timeout')) || 0; // --timeout beats every per-gate limit

const PORT_BASE = 8800; // keep in step with TEST_PORT_MIN in hub/test/_hub.mjs
const BAND = 100;

// ----------------------------------------------------------------------------- running
/** Is something listening on this port right now? Cheaper and more honest than a process list: what a leaked
 * hub does to the next gate is occupy a port from the test band and add load, and both are observable without
 * depending on whether this process is allowed to see another session's processes. */
function portBusy(port, timeoutMs = 250) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const done = (busy) => { socket.destroy(); resolve(busy); };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
    socket.setTimeout(timeoutMs);
  });
}

/**
 * What the machine looked like when a verdict was reached. A gate whose budget is measured in wall-clock
 * seconds (a cushion fill, a liveness interval, a hub boot) goes red for two very different reasons and the
 * failure text cannot tell them apart: the behaviour moved, or twenty stranded hubs were eating the CPU. On
 * 2026-11-15 an evening of bisecting went into gates that were simply being starved — `load1min` 15 to 22,
 * 29 live `hub/index.js` processes — so every non-PASS row now carries the measurement next to it.
 * Process counts are best effort: a sandboxed runner may not see another session's processes, so they appear
 * only when non-zero, beside the port-band occupancy, which is always visible.
 */
async function boxSnapshot(rootPid, port) {
  const probes = [];
  for (let p = PORT_BASE; p < PORT_BASE + BAND; p++) probes.push(portBusy(p));
  const busy = await Promise.all(probes);
  const mine = busy[(port - PORT_BASE) % BAND];
  const ps = spawnSync('ps', ['-axo', 'pid=,ppid=,args='], { encoding: 'utf8' });
  let hubs = 0;
  let leftBehind = 0;
  if (ps.status === 0) {
    const rows = ps.stdout.split('\n').map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean);
    hubs = rows.filter(([, , args]) => /hub\/index\.js/.test(args)).length;
    const childrenOf = new Map();
    for (const [, pid, ppid] of rows) {
      if (!childrenOf.has(ppid)) childrenOf.set(ppid, []);
      childrenOf.get(ppid).push(pid);
    }
    for (const stack = [String(rootPid)]; stack.length;) {
      for (const child of childrenOf.get(stack.pop()) || []) { leftBehind++; stack.push(child); }
    }
  }
  const bits = [`load1min=${os.loadavg()[0].toFixed(1)}`,
    `band=${busy.filter(Boolean).length}/${BAND} ports held` + (mine ? `, including this gate's ${port}` : ''),
    `hubs-visible=${hubs}`];
  if (leftBehind) bits.push(`still-running-under-this-gate=${leftBehind}`);
  return ` (box: ${bits.join(', ')})`;
}

const CIRCUIT_KEEP = process.env.SCENIX_ADDON_CIRCUIT === 'keep';
// The tier the circuit policy keys on is the directory the gate lives in, not a list someone has to remember to
// update: anything under hub/test/ boots its own hub, and that is the only kind of gate the circuit can blind.
const isHubTier = (file) => String(file).split(path.sep).join('/').startsWith('hub/test/');

function run(check, index) {
  const port = PORT_BASE + (index % BAND); // tests that boot the hub take their port from here
  // The band is 100 wide because this is a shared box: strays from other sessions squat on the low end, and a
  // test handed an occupied port spends its first minute looking for a free one.
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    const skip = SKIPPED.get(check.name);
    const quarantine = QUARANTINE.get(check.name);
    const extraArgs = typeof skip === 'object' && typeof skip.args === 'function' && process.env[skip.needsEnv]
      ? skip.args(process.env)
      : [];
    if (process.env.TEST_TRACE) {
      const merged = Object.assign({}, process.env, GATE_ENV.get(check.name) || {}, (quarantine && quarantine.env) || {});
      console.error(`trace ${check.file} port=${port} GS_GATEWAY=${mergedGsGateway(merged)} GATEWAY=${merged.GATEWAY || '(default)'}`);
    }
    const child = spawn(process.execPath, [path.join(ROOT, check.file), ...extraArgs], {
      cwd: ROOT,
      env: {
        ...process.env,
        ...(GATE_ENV.get(check.name) || {}),
        ...(quarantine && quarantine.env ? quarantine.env : {}),
        TEST_PORT: String(port),
        TEST_ALL: '1',
        ...(isHubTier(check.file) && !CIRCUIT_KEEP && process.env.ADDON_FAIL_COOLDOWN_MS === undefined
          ? { ADDON_FAIL_COOLDOWN_MS: '0' } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      // Its own process group, so the timeout kill below reaches the hub the gate booted as well as the gate.
      // The kill escalates (SIGTERM, grace, SIGKILL) because a SIGKILL cannot run the child's cleanup hooks: a
      // gate killed on its limit would otherwise leave its hub holding a port from this band and — for gates
      // that copy `hub/data` into a temp tree — gigabytes of fixture behind it. Measured on this box: 73 such
      // surviving trees, ≈ 89.6 GB, all of them from runs the old immediate SIGKILL ended.
      detached: true,
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; if (stdout.length > 400_000) stdout = stdout.slice(-200_000); });
    child.stderr.on('data', (chunk) => { stderr += chunk; if (stderr.length > 400_000) stderr = stderr.slice(-200_000); });

    // A gate's own limit (LIMITS) only applies to --full: in --quick a gate that takes minutes is itself the
    // bug being reported, so the short cap stays short.
    const limit = timeoutOverride || (!quick && LIMITS.get(check.name)) || defaultTimeout;
    let killedBy = null;
    // Grace between the catchable signal and the uncatchable one. Every gate that registers cleanup does so on
    // `exit`/SIGINT/SIGTERM (scripts/check-update-path.mjs:68-79 is one), and those handlers simply do not run
    // under SIGKILL — so an immediate SIGKILL turns each timed-out red into leftover disk, and that leftover is
    // what makes the *next* timing gate fail for a reason unrelated to its contract. The grace has to be long
    // enough for the handler to finish, not merely start: measured on that gate at an 8 s cap, a 5 s grace left
    // 7.28 GB behind (row reads `exited signal SIGKILL`) while 15 s printed `temp tree removed: 8.30 GB`.
    // KILL_GRACE_MS=0 restores the old immediate kill.
    const graceEnv = process.env.KILL_GRACE_MS; // unset = 15 s of grace
    const graceMs = graceEnv === undefined ? 15_000 : Math.max(0, Number(graceEnv) || 0);
    const groupSignal = (sig) => {
      try { process.kill(-child.pid, sig); } catch { child.kill(sig); } // whole group: gate plus any hub it started
    };
    let escalation = null;
    const timer = setTimeout(() => {
      killedBy = `timeout ${Math.round(limit / 1000)}s`;
      if (!graceMs) return groupSignal('SIGKILL');
      groupSignal('SIGTERM');
      escalation = setTimeout(() => groupSignal('SIGKILL'), graceMs);
      if (escalation.unref) escalation.unref();
    }, limit);

    child.on('error', (error) => {
      clearTimeout(timer);
      if (escalation) clearTimeout(escalation);
      resolve({ check, status: 'ERROR', seconds: (Date.now() - started) / 1000, code: null, output: String(error.stack || error), killedBy });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (escalation) clearTimeout(escalation);
      const output = (stdout.trim() ? stdout.trim() + '\n' : '') + (stderr.trim() ? stderr.trim() + '\n' : '');
      const labels = quarantine ? failLabels(output) : [];
      let status = code === 0 ? 'PASS' : 'FAIL';
      if (code !== 0 && !killedBy && tolerate(quarantine, labels)) status = 'XFAIL';
      if (code === 0 && quarantine && Array.isArray(quarantine.expectedFail) && quarantine.expectedFail.length) {
        status = 'XPASS'; // the finding closed itself; delete the QUARANTINE entry and this gate turns strict
      }
      (async () => {
        let box = '';
        if (code !== 0) { try { box = await boxSnapshot(child.pid, port); } catch {} }
      resolve({
        check,
        status,
        seconds: (Date.now() - started) / 1000,
        code: killedBy ? null : code,
        signal,
        labels,
        output: output.trim(),
        killedBy,
        box,
      });
      })();
    });
  });
}

const pad = (text, width) => String(text).padEnd(width);
const tail = (text, lines) => {
  const all = String(text || '').split('\n').filter((line) => line.trim());
  return all.length <= lines ? all.join('\n') : [...all.slice(0, 3), `… ${all.length - lines} lines omitted …`, ...all.slice(-lines)].join('\n');
};

async function main() {
  const found = discover();
  // Bench-bound gates drive a screen that exactly one harness can hold. Detected by reading the source for an `adb`
  // call rather than hand-listed, because the list would rot the day a gate starts or stops touching a device — and
  // a stale entry silently re-opens the contention it was meant to prevent. Measured reason: two devices are attached
  // to this box (`emulator-5554`, `192.168.0.45:5555`), and audio-pref's full proof read 37/40 with three reds whose
  // dump showed player chrome where a sheet should have been — the press was fine, another harness had the screen.
  // Only discovered gates matter here; the ones needing a device are already kept out of discovery (DEVICE_GATES).
  const adbList = new Set(adbTouchingScripts(['scripts', 'hub/test'], ROOT));
  const bench = new Set(found.map((check) => check.file).filter((file) => adbList.has(file)).map((f) => f.split('/').pop()));
  const wanted = found.filter((check) => {
    if (only.length) return only.some((needle) => check.name.includes(needle) || check.file.includes(needle));
    // A skipped gate always runs when its own opt-in variable is set — TEST_HUB_URL names a household hub,
    // WEB_PARITY asks for the browser matrix. Opting in beats the tier filter, because asking for a gate by
    // name out loud is exactly the case the tier budgets are meant to keep out.
    const skip = SKIPPED.get(check.name);
    if (skip?.needsEnv && process.env[skip.needsEnv]) return true;
    if (skip) return false; // skipped gates never run unasked, whatever their tier label says
    if (quick) return check.tier === 'quick';
    // --full: everything headless that answers without a device, a browser or somebody's swarm.
    if (check.tier === 'browser-or-device' || check.tier === 'live-hub') return false;
    return true;
  });
  const skipped = found.filter((check) => !wanted.includes(check));

  if (listOnly) {
    for (const check of found) {
      const q = QUARANTINE.get(check.name);
      console.log(`${pad(check.tier, 18)} ${check.file}${q ? `   [quarantine: ${q.owner}/${q.findings}]` : ''}`);
    }
    console.log('\nskipped by default:');
    for (const check of skipped) console.log(`  ${check.file} — ${whyNot(check.name)}`);
    console.log('\nquarantined (runs, but its known-red assertions are reported as XFAIL):');
    if (!QUARANTINE.size) console.log('  (none — every discovered gate is strict right now)');
    for (const [name, entry] of QUARANTINE) {
      console.log(`  scripts/${name} — owner ${entry.owner}, findings ${entry.findings}`);
      for (const label of entry.expectedFail || ['(every failure it prints until the finding closes)']) {
        console.log(`      may fail: ${label}`);
      }
      if (entry.note) console.log(`      note: ${entry.note}`);
    }
    console.log('\nnot discovered (need a device or a browser, run them by hand):');
    for (const [name, reason] of DEVICE_GATES) console.log(`  scripts/${name} — ${reason}`);
    return 0;
  }

  if (!wanted.length) {
    console.error('test-all: no checks matched. --only named nothing that exists.');
    for (const check of found) console.error(`  available: ${check.file}`);
    return 2;
  }

  const startedAll = Date.now();
  const width = Math.min(46, Math.max(...wanted.map((check) => check.name.length)) + 2);
  console.log(`test-all: ${wanted.length} gate(s), ${jobs} at a time, node ${process.version}, ${new Date().toISOString()}`);
  // Say up front which gates are running with the add-on failure circuit open, and why that is a fact about the
  // harness rather than about the product: the circuit (hub/core/addons.js FAIL_COOLDOWN_MS, 60 s by default)
  // exists so a saturated household line does not pay a full timeout per request — a real viewer cost. A hub
  // gate's fixture add-on is a local process, and one contended timeout against it is enough to make that hub
  // refuse its own fixture for a minute, inside assertion windows that are usually shorter than the refusal.
  // Measured once in a 64-gate `--full` sweep, where a hub gate failed on `not found` for exactly that reason
  // and nothing in its output said so. So the circuit is opened for the hub tier here, out loud: a green hub
  // gate proves the rule under test, not that the circuit never misfires. SCENIX_ADDON_CIRCUIT=keep runs them
  // with the real cooldown; an explicit ADDON_FAIL_COOLDOWN_MS in the environment always wins.
  const hubGates = wanted.filter((check) => isHubTier(check.file)).length;
  if (hubGates) {
    const state = CIRCUIT_KEEP ? 'closed as asked (SCENIX_ADDON_CIRCUIT=keep)'
      : process.env.ADDON_FAIL_COOLDOWN_MS !== undefined ? `set by the operator to ${process.env.ADDON_FAIL_COOLDOWN_MS}ms`
      : 'open (ADDON_FAIL_COOLDOWN_MS=0)';
    console.log(`test-all: add-on failure circuit ${state} for ${hubGates} hub-tier gate(s); a green there does not prove the circuit never misfires`);
  }
  console.log(`${pad('GATE', width)}${pad('TIER', 15)}${pad('RESULT', 8)}WALL`);

  const results = [];
  // Gates whose verdicts carry an absolute timing budget run after everything else, alone. Their numbers
  // move with contention rather than behaviour, so sharing the machine with them turns a green branch red
  // for a reason no one can act on. The cost is wall time only: nothing is skipped and no bar is lowered.
  const solo = wanted
    .filter((check) => ISOLATED.has(check.name) || bench.has(check.name))
    .sort((a, b) => Number(bench.has(a.name)) - Number(bench.has(b.name))); // timing judges first, bench last
  const crowd = wanted.filter((check) => !ISOLATED.has(check.name) && !bench.has(check.name));
  const soloClock = solo.filter((check) => ISOLATED.has(check.name)).length;
  console.log(`test-all: ${solo.length} gate(s) will run alone at the end (${soloClock} judge wall-clock numbers, ` +
    `${solo.length - soloClock} touch the bench — they drive or merely discuss a device, and only one harness can hold one serial at a time)`);
  // The sweep only ever *peeks* at the bench (scripts/bench-lock.mjs): it never acquires, never waits, and never changes a
  // verdict. A gate that goes red because another harness holds the screen would replace one ambiguity with another — a
  // false regression — so contention is reported and the row still runs. Manual proofs are the ones that block-with-a-timeout,
  // because there the human can act on the holder line.
  const contested = contention();
  if (contested.length) {
    console.log(`test-all: bench already claimed by ${contested.length} other harness(es); bench gates still run, and a red on one may be contention:`);
    for (const rec of contested) {
      const age = Math.round((Date.now() - (Number(rec.acquiredAt) || Date.now())) / 1000);
      // Both directions of the per-serial port resource are named, because a waiter that sees only "tcp:9224" cannot tell
      // whether someone stole its clip-server reverse or merely opened a DevTools forward in the other direction. A cause
      // tag is listed beside them for the same reason: it says which viewer action this holder knows it re-asked for
      // (`cause=audio`), so a gap in someone else's log does not have to be read as a stolen screen.
      const maps = [...(rec.reverses || []).map((r) => `${r.remote}->${r.local}`),
        ...(rec.forwards || []).map((r) => `fwd ${r.remote}->${r.local}`),
        ...(rec.generations || []).map((g) => `cause=${g.tag}`)].join(' ');
      console.log(`  ${rec.serial}: pid ${rec.pid ?? '?'} as "${rec.label ?? '?'}" for ${age}s${maps ? ` (${maps})` : ''}`);
    }
  }
  // Presence, not possession: the sweep tells anyone working by hand that it is driving devices right now, without ever
  // taking an exclusive lock (a blocked sweep behind a wedged proof costs wall time; a red caused by contention costs trust,
  // so the runner keeps running and only reports). The serial is '*' because a gate chooses its own target — claiming a
  // specific one would be a guess dressed up as a fact.
  let stamp = null;
  if (solo.length - soloClock > 0) {
    stamp = announcePresence({
      label: 'test-all sweep',
      detail: `${solo.filter((c) => bench.has(c.name)).map((c) => c.name).join(', ')}`,
    });
  }
  const queue = crowd.slice();
  const workers = Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    while (queue.length) {
      const check = queue.shift();
      const result = await run(check, results.length + queue.length);
      results.push(result);
      const mark = `${result.status}${result.killedBy ? ` (${result.killedBy})` : ''}`;
      // 18 wide: 'browser-or-device' is the longest tier label and a cramped column hides it behind a name.
      console.log(`${pad(result.check.name, width)}${pad(result.check.tier, 18)}${pad(mark, 8)}${result.seconds.toFixed(2)}s${result.box}`);
    }
  });
  await Promise.all(workers);
  for (const check of solo) {
    const result = await run(check, 0);
    results.push(result);
    const mark = `${result.status}${result.killedBy ? ` (${result.killedBy})` : ''}`;
    console.log(`${pad(result.check.name, width)}${pad(result.check.tier, 18)}${pad(mark, 8)}${result.seconds.toFixed(2)}s (alone)${result.box}`);
    if (bench.has(check.name) && result.status !== 'PASS') {
      // A red on a bench gate is two different claims: the behaviour changed, or another harness had the screen when
      // this one looked. They look identical in a sweep and cost very different triage, so the run says which to do
      // first — audio-pref measured 37/40 with three unrelated-looking reds against 5/5 twice on the same APK alone.
      console.log(`  bench-bound: re-run it by itself before calling this a regression — node scripts/test-all.mjs --only ${check.name.replace(/\.(mjs|cjs|js)$/, '')}`);
      console.log('  who else has the bench right now: node scripts/bench-lock.mjs status');
    }
  }

  if (stamp) stamp.stop();

  results.sort((a, b) => a.check.name.localeCompare(b.check.name));
  const okStatuses = new Set(['PASS', 'XFAIL', 'XPASS']);
  const quarantined = results.filter((result) => result.status === 'XFAIL' || result.status === 'XPASS');
  const failed = results.filter((result) => !okStatuses.has(result.status));
  const wall = ((Date.now() - startedAll) / 1000).toFixed(2);
  const github = process.env.GITHUB_ACTIONS === 'true';

  for (const result of quarantined) {
    const entry = QUARANTINE.get(result.check.name) || {};
    const label = `${result.check.name} ${result.status} (owner: ${entry.owner || '?'}, findings: ${entry.findings || '?'})`;
    if (github) console.log(`\n::warning title=quarantined ${label}::${entry.note || ''}`);
    else console.log(`\n--- ${label} ---`);
    if (result.status === 'XPASS') {
      console.log(`  it passed. Delete its QUARANTINE entry in scripts/test-all.mjs — that is what closes ${entry.findings || 'the finding'}.`);
      continue;
    }
    if (result.status === 'PASS' && entry.expectedFail === null) {
      // The entry tolerates everything this gate prints, and today it printed nothing red. Keep saying so: an
      // unbounded entry is the one most likely to outlive its finding.
      console.log('  it ran clean under a whole-gate entry — if that was the last red, delete the entry.');
    }
    for (const text of result.labels) console.log(`  expected red: ${text}`);
    // Registered as red but green this run. Some quarantined assertions are intermittent under parallel load
    // (the seam's auto-spawn pair is one), and some get fixed quietly; saying which ones went quiet keeps
    // the entry honest instead of letting it look permanent.
    if (Array.isArray(entry.expectedFail)) {
      const got = result.labels.map((text) => text.toLowerCase());
      const quiet = entry.expectedFail.filter((want) => {
        const w = want.toLowerCase();
        return !got.some((have) => have === w || have.includes(w) || w.includes(have));
      });
      for (const want of quiet) console.log(`  registered as red, green in this run: ${want}`);
    }
    if (!result.labels.length) console.log(`  exit ${result.code ?? `signal ${result.signal}`} with no labelled failures printed`);
    console.log(`  not tolerated by this entry (would fail the run): any other assertion in the same gate`);
  }

  for (const result of failed) {
    const detail = tail(result.output, 25) || '(no output)';
    if (github) console.log(`\n::error title=${result.check.name} failed::exit ${result.code ?? result.signal} ${result.killedBy || ''}`.trim());
    else console.log(`\n--- ${result.check.file} exited ${result.code ?? `signal ${result.signal}`} ---`);
    if (github) console.log(`::group::${result.check.file} output`);
    console.log(detail);
    if (github) console.log('::endgroup::');
  }

  if (skipped.length) {
    // A slow-tier gate is skipped by choice, not because the box can't run it: its pass/fail is simply unmeasured by
    // this sweep. Say that separately from device/browser/live-hub skips, so "49/53 passed" cannot be read as
    // "everything else is green" — measured tonight, play-decision-ladder.mjs was red in 4/4 solo runs while every
    // --quick sweep on this box reported a clean sheet apart from four device gates.
    const unmeasured = skipped.filter((check) => check.tier === 'slow');
    const unavailable = skipped.filter((check) => check.tier !== 'slow');
    console.log(`\nskipped here (${skipped.length}): ${skipped.map((check) => `${check.name} [${check.tier}]`).join(', ')}`);
    if (unmeasured.length) {
      console.log(`  NOT RUN BY THIS SWEEP, status unknown (${unmeasured.length}): `
        + `${unmeasured.map((check) => check.name).join(', ')}`);
      console.log('  those are tier-skipped, not environment-skipped — `--full --only <name>` measures one of them.');
    }
    for (const check of skipped) console.log(`  ${check.name}: ${whyNot(check.name)}`);
  }

  const strict = results.filter((result) => result.status === 'PASS').length;
  const xfail = results.filter((result) => result.status === 'XFAIL').length;
  console.log(`\ntest-all: ${results.length - failed.length}/${results.length} passed in ${wall}s (wall)` +
    ` — ${strict} strict, ${xfail} quarantined XFAIL`);
  if (quarantined.length) {
    console.log(`test-all: ${quarantined.length} gate(s) reported as quarantined, not as failures; ` +
      `see QUARANTINE in scripts/test-all.mjs for who owns each.`);
  }
  if (failed.length) {
    console.log(`test-all FAILED:\n${failed.map((result) => `  ${result.check.file}  ${result.killedBy || `exit ${result.code}`}`).join('\n')}`);
    return 1;
  }
  return 0;
}

main().then((code) => process.exit(code)).catch((error) => {
  console.error('test-all crashed:', error?.stack || error);
  process.exit(2);
});
