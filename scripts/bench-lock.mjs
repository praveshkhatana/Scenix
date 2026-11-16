#!/usr/bin/env node
/*
 * One screen, many harnesses: a per-serial bench lock.
 *
 * Why this exists, measured rather than imagined. audio-pref's full proof read 37/40 with three reds in one scenario
 * ("copy row not found") while the *same APK* read 5/5 twice when run alone; the dump in the red run showed player chrome
 * where a sheet should have been, so the press was fine and another harness held the screen. This box has two attached
 * targets (`emulator-5554`, `192.168.0.45:5555`), and the resource that collides is not only the screen: `adb reverse`
 * maps `tcp:8123` on a given serial to exactly one host port, and clip URLs are baked into tracked fixture assets, so a
 * second harness cannot simply pick another local port. The unit that has to be exclusive is therefore **the serial**, and
 * the lock names the reverses its holder registered so a waiter can see what is actually claimed.
 *
 * Three rules, taken from the way today's incidents actually went:
 *   1. Keyed by serial, and a holder line lists the `adb reverse` pairs it registered.
 *   2. A sweep must never go red *because* somebody else holds the bench — contention would become a false regression,
 *      which is the failure this whole file exists to make legible. So `test-all` only peeks and warns; a manual proof
 *      blocks with a timeout and then proceeds anyway, printing who held it.
 *   3. Stealing is automatic, because harnesses get SIGKILLed and a crashed AVD leaves a lock behind. Liveness is checked
 *      by pid (same host) and by heartbeat age (any host); the previous holder's pid and age are always printed.
 *
 * Node built-ins only, like everything else in this repo. Locks live under os.tmpdir() so they never dirty a worktree.
 */

import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

const LOCK_BASE = process.env.TMPDIR || ostmpdir();
export const LOCK_DIR = process.env.SCENIX_BENCH_LOCK_DIR || join(LOCK_BASE, 'scenix-bench-lock');
function ostmpdir() { try { return tmpdir(); } catch { return '/tmp'; } }
// A holder rewrites its own heartbeat this often; a lock silent for longer than the stale window is treated as abandoned
// whether or not its pid still exists — a process can be alive and wedged, and a cross-host pid is meaningless locally.
export const HEARTBEAT_MS = Number(process.env.SCENIX_BENCH_HEARTBEAT_MS || 15_000);
export const STALE_MS = Number(process.env.SCENIX_BENCH_STALE_MS || 90_000);

/**
 * The four reasons the player accepts for starting a new request generation, agreed with the player side so the
 * words written into a lock record are the words that appear after `cause=` in the app's own `PICTURE` line. A gate
 * can pin call sites against this list instead of trusting each script to invent a tag.
 */
export const PLAY_CAUSES = ['play', 'audio', 'source', 'live'];

const safe = (serial) => String(serial).replace(/[^A-Za-z0-9._-]/g, '_');
const lockPath = (serial) => join(LOCK_DIR, `${safe(serial)}.lock`);

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readLock(file) {
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch { return null; }
  try { return JSON.parse(raw); } catch {
    // Truncated because something died mid-write. Treat it as a stale holder rather than as no holder: an unreadable
    // file must not look like a free bench, or every crash becomes invisible contention.
    return { serial: null, pid: null, host: null, label: '(unreadable lock file)', unparseable: true };
  }
}

function alive(rec) {
  if (!rec || !rec.pid) return false;
  const now = Date.now();
  const beat = Math.max(Number(rec.heartbeatAt) || 0, Number(rec.acquiredAt) || 0);
  if (now - beat > STALE_MS) return false;
  if (rec.host && rec.host !== hostname()) return true; // cannot probe another machine's pid; age is the only signal
  try { process.kill(rec.pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

export function peek(serial) {
  const rec = readLock(lockPath(serial));
  if (!rec) return { free: true, serial };
  return { free: !alive(rec), serial, holder: rec, stale: !alive(rec) };
}

/** Every lock on this box, live or abandoned — what `status` prints and what the runner warns from. */
export function holders() {
  let names = [];
  try { names = readdir(LOCK_DIR); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.lock')) continue;
    const rec = readLock(join(LOCK_DIR, name));
    if (rec) out.push({ ...rec, live: alive(rec), file: join(LOCK_DIR, name) });
  }
  return out.sort((a, b) => String(a.serial).localeCompare(String(b.serial)));
}

// No cache here on purpose: the whole point of the file is that it describes whoever holds the bench *right now*, and a
// cached listing would report yesterday's holder as today's contention.
function readdir(dir) { return readdirSync(dir); }

const describe = (rec) => {
  const age = Math.round((Date.now() - (Number(rec.acquiredAt) || Date.now())) / 1000);
  const revs = (rec.reverses || []).map((r) => `${r.remote}->${r.local}`).join(' ');
  const fwds = (rec.forwards || []).map((r) => `fwd ${r.remote}->${r.local}`).join(' ');
  // A request generation this holder caused, by name rather than by timing (`cause=audio`), so a reader does not
  // have to infer from a gap in the log that the viewer changed the audio and the app re-asked for the same copy.
  const causes = (rec.generations || []).map((g) => `cause=${g.tag}`).join(' ');
  const maps = [revs, fwds, causes].filter(Boolean).join(' ') || 'no port mappings registered';
  return `pid ${rec.pid ?? '?'} on ${rec.host ?? '?'} holding ${rec.serial ?? '?'} as "${rec.label ?? '?'}" for ${age}s (${maps})`;
};

/**
 * Claim a bench. `mode: 'peek'` never writes and never waits — that is what the sweep uses so contention can only ever
 * be reported, never turned into a red. Otherwise this blocks up to `waitMs`, prints who held it, and then takes the lock
 * anyway rather than failing, because a waiter that dies on contention is just a different kind of false red.
 */
export function acquire(serial, opts = {}) {
  const label = opts.label || `pid ${process.pid}`;
  const waitMs = opts.waitMs === undefined ? 30_000 : Number(opts.waitMs);
  const file = lockPath(serial);
  const peeked = peek(serial);
  if (opts.mode === 'peek') return { handle: null, ...peeked, waitedMs: 0, note: '' };

  try { mkdirSync(LOCK_DIR, { recursive: true }); } catch { /* exists */ }

  // Re-entrant: the same process may hold the same serial twice (a proof that wraps a sub-step in its own helper).
  const mine = readLock(file);
  if (mine && mine.pid === process.pid && alive(mine)) {
    return { handle: makeHandle(serial, file, mine), alreadyHeld: true, waitedMs: 0, note: '' };
  }

  const started = Date.now();
  let warnedAbout = null;
  for (;;) {
    try {
      const fd = openSync(file, 'wx', 0o644);
      const rec = {
        v: 1, serial, pid: process.pid, host: hostname(), label,
        reverses: [], forwards: [], generations: [], acquiredAt: Date.now(), heartbeatAt: Date.now(),
      };
      writeSync(fd, JSON.stringify(rec)); closeSync(fd);
      const tookAfter = Date.now() - started;
      const seen = presence(serial);
      const swept = seen.length
        ? ` | sweep(s) present on this box: ${seen.map((s) => `pid ${s.pid} as "${s.label}" for ${Math.round((Date.now() - s.acquiredAt) / 1000)}s${s.detail ? ` [${s.detail}]` : ''}`).join('; ')}`
        : '';
      const note = `${warnedAbout ? `bench had been ${describe(warnedAbout)}${warnedAbout.stolen ? ' — stolen as abandoned' : ' — proceeded anyway after waiting'}` : ''}${swept}`.trim();
      return { handle: makeHandle(serial, file, rec), waitedMs: tookAfter, note, stoleFrom: warnedAbout || null };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const cur = readLock(file);
      if (!cur) { try { unlinkSync(file); } catch { /* raced */ } continue; }
      if (!alive(cur)) {
        warnedAbout = { ...cur, stolen: true };
        try { renameSync(file, `${file}.stale-${process.pid}-${Date.now()}`); } catch { /* raced away */ }
        continue;
      }
      if (Date.now() - started >= waitMs) {
        warnedAbout = { ...cur, stolen: false };
        try { unlinkSync(file); } catch { /* raced away */ }
        continue;
      }
      warnedAbout = { ...cur, pending: true };
      sleep(Math.min(250, Math.max(20, waitMs - (Date.now() - started))));
      warnedAbout = { ...cur, stolen: false };
    }
  }
}

function makeHandle(serial, file, rec) {
  let closed = false;
  const beat = () => {
    if (closed) return;
    const cur = readLock(file);
    // Only rewrite while it is still ours. Somebody else's steal must not be clobbered back to life by our heartbeat.
    if (cur && cur.pid === process.pid) {
      cur.heartbeatAt = Date.now();
      try {
        const tmp = `${file}.tmp-${process.pid}`;
        const fd = openSync(tmp, 'wx', 0o644);
        writeSync(fd, JSON.stringify(cur)); closeSync(fd);
        renameSync(tmp, file);
      } catch { /* raced; the next beat or release will sort it out */ }
    }
  };
  const timer = setInterval(beat, HEARTBEAT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  const release = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    const cur = readLock(file);
    if (cur && cur.pid === process.pid) { try { unlinkSync(file); } catch { /* already gone */ } }
  };
  const noteEntry = (bucket, entry, alreadySeen) => {
    const cur = readLock(file);
    if (!cur || cur.pid !== process.pid) return false;
    // Two directions of the same per-serial resource: `reverse` is device→host (the clip-server trick audio-pref's proof
    // uses), `forward` is host→device (`tvsweep`'s DevTools port 9224). Recording both under one label would let a waiter
    // conclude a reverse was stolen when only a forward moved, so the buckets stay named as they are in `adb`.
    cur[bucket] = cur[bucket] || [];
    if (!cur[bucket].some(alreadySeen)) cur[bucket].push(entry);
    cur.heartbeatAt = Date.now();
    try {
      const tmp = `${file}.tmp-${process.pid}`;
      const fd = openSync(tmp, 'wx', 0o644);
      writeSync(fd, JSON.stringify(cur)); closeSync(fd);
      renameSync(tmp, file);
    } catch { return false; }
    return true;
  };
  const noteMap = (bucket, remote, local) =>
    noteEntry(bucket, { remote, local: String(local) }, (r) => r.remote === remote);
  // Signal-safe teardown, the same shape audio-pref's proof already uses. Nothing here survives `kill -9`, which is why
  // stealing is automatic instead of a courtesy.
  const onSignal = () => release();
  process.on('exit', onSignal);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  return { serial, file, label: rec.label, pid: process.pid, release,
    noteReverse: (remote, local) => noteMap('reverses', remote, local),
    noteForward: (remote, local) => noteMap('forwards', remote, local),
    // Which viewer action this holder knows it caused a new ask for. One entry per tag per claim: the question a
    // reader has is "did this holder touch the generation at all, and for what reason", not how many times the
    // retry fired — the player's own log answers that with its timestamps.
    noteGeneration: (tag) => {
      const value = String(tag);
      return noteEntry('generations', { tag: value, known: PLAY_CAUSES.includes(value) },
        (r) => r.tag === value);
    },
    heartbeat: beat };
}

/**
 * Every script under the given directories that drives a device, decided by reading for an `adb` call. One implementation
 * on purpose: the sweep schedules off this list and a gate can assert that every name on it participates in the lock, so
 * the roster cannot rot when somebody adds a tenth bench script. Returns repo-relative paths, sorted.
 */
export function adbTouchingScripts(dirs = ['scripts', 'hub/test'], root = process.cwd()) {
  const out = [];
  for (const dir of dirs) {
    let names = [];
    try { names = readdir(join(root, dir)); } catch { continue; }
    for (const name of names.sort()) {
      if (!/\.(mjs|cjs|js)$/.test(name)) continue;
      const rel = join(dir, name);
      let src = '';
      try { src = readFileSync(join(root, rel), 'utf8'); } catch { continue; }
      if (/\badb\b/.test(src)) out.push(rel);
    }
  }
  return out;
}

const stampPath = (serial) => join(LOCK_DIR, `${safe(serial)}.sweep`);

/**
 * Presence without possession: a sweep writes this so a manual proof can see a harness is driving devices even though the
 * sweep never takes an exclusive lock (audio-pref's asymmetry, asked and answered — the information should flow both ways,
 * serialization was not the price). A stamp claims no serial; `'*'` means "some device on this box, exact target unknown",
 * which is honest because the runner does not know which serial its gates will pick.
 */
/**
 * Delete presence records whose owner is gone. Cosmetic by construction — audio-pref verified that a lingering stamp never
 * misleads: `presence()` filters on liveness, so their measured reader saw `[]`, an empty note, and `bench locks: none`.
 * Stamps claim nothing, so unlike a corrupt *lock* (kept and renamed, because it may still describe a holder) an unreadable
 * or dead stamp is safe to drop. A sweep killed past its teardown would otherwise accumulate one file per crash.
 */
function pruneStaleStamps() {
  let names = [];
  try { names = readdir(LOCK_DIR); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith('.sweep')) continue;
    const file = join(LOCK_DIR, name);
    const rec = readLock(file);
    if (rec && rec.pid === process.pid) continue;   // ours, live or mid-beat
    if (rec && alive(rec)) continue;                // another sweep still announcing
    try { unlinkSync(file); removed++; } catch { /* raced away */ }
  }
  return removed;
}

export function announcePresence({ label = 'sweep', serial = '*', detail = '' } = {}) {
  try { mkdirSync(LOCK_DIR, { recursive: true }); } catch { /* exists */ }
  pruneStaleStamps();
  const file = stampPath(serial);
  const write = () => {
    const tmp = `${file}.tmp-${process.pid}`;
    try {
      const fd = openSync(tmp, 'wx', 0o644);
      writeSync(fd, JSON.stringify({ v: 1, kind: 'presence', serial, pid: process.pid, host: hostname(), label, detail, acquiredAt: Date.now(), heartbeatAt: Date.now() }));
      closeSync(fd);
      renameSync(tmp, file);
    } catch { /* raced with our own beat */ }
  };
  write();
  const timer = setInterval(write, HEARTBEAT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    const cur = readLock(file);
    if (cur && cur.pid === process.pid) { try { unlinkSync(file); } catch { /* gone */ } }
  };
  process.on('exit', stop);
  return { file, serial, label, stop };
}

/** Live presence stamps relevant to a serial (own pid excluded). */
export function presence(serial = null) {
  let names = [];
  try { names = readdir(LOCK_DIR); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.sweep')) continue;
    const rec = readLock(join(LOCK_DIR, name));
    if (!rec || rec.pid === process.pid || !alive(rec)) continue;
    if (serial && rec.serial !== '*' && rec.serial !== serial) continue;
    out.push(rec);
  }
  return out;
}

/** Non-acquiring probe for anything that only wants to warn: what the sweep calls. */
export function contention() {
  return holders().filter((rec) => rec.live && rec.pid !== process.pid);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'status' || !cmd) {
    const pruned = pruneStaleStamps();
    if (pruned) console.log(`(dropped ${pruned} abandoned presence record(s); they claim nothing, so no reader was misled)`);
    const list = holders();
    if (!list.length) console.log('bench locks: none');
    for (const rec of list) console.log(`  ${rec.live ? 'HELD ' : 'STALE'} ${describe(rec)}`);
    for (const stamp of presence()) {
      const age = Math.round((Date.now() - stamp.acquiredAt) / 1000);
      console.log(`  PRESENT (no claim) pid ${stamp.pid} on ${stamp.host} as "${stamp.label}" for ${age}s on serial ${stamp.serial}${stamp.detail ? ` [${stamp.detail}]` : ''}`);
    }
    process.exit(0);
  }
  if (cmd === 'probe') {
    const serial = rest[0];
    if (!serial) { console.error('usage: bench-lock probe <serial>'); process.exit(2); }
    const p = peek(serial);
    if (!p.holder) console.log(`bench free: ${serial}`);
    else if (p.free) console.log(`bench claimable: ${serial} — abandoned lock left behind by ${describe(p.holder)}`);
    else console.log(`bench held: ${describe(p.holder)}`);
    process.exit(p.free ? 0 : 1);
  }
  if (cmd === 'hold') {
    const serial = rest[0] || 'emulator-5554';
    const at = rest.indexOf('--label');
    const label = at >= 0 ? rest[at + 1] : 'manual hold';
    const wt = rest.indexOf('--wait');
    const waitMs = wt >= 0 ? Number(rest[wt + 1]) : 5_000;
    const got = acquire(serial, { label, waitMs });
    console.log(`acquired ${serial}${got.alreadyHeld ? ' (already held by this pid)' : ''} after ${got.waitedMs}ms`);
    if (got.note) console.log(`  ${got.note}`);
    const rt = rest.indexOf('--reverse');
    if (rt >= 0) { const [remote, local] = String(rest[rt + 1]).split('='); got.handle.noteReverse(remote, local); }
    console.log(`holding until SIGINT/SIGTERM — release with: kill ${process.pid}`);
    // Asynchronous on purpose. A synchronously blocked main thread cannot run the signal handlers, so `sleep()` here would
    // mean the polite teardown never fires and every demo hold ends as a stale lock — measured before this was fixed: a
    // SIGTERM'd `hold` left the file behind and the next sweep printed it as abandoned.
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 3_600_000); // not unref'd: this is what keeps a demo hold alive
      for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { clearTimeout(timer); resolve(); });
    });
    got.handle.release();
    process.exit(0);
  }
  console.error('usage: node scripts/bench-lock.mjs [status | probe <serial> | hold <serial> [--label L] [--wait MS] [--reverse tcp:8123=8123]]');
  process.exit(2);
}
