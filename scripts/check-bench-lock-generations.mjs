#!/usr/bin/env node
/*
 * Guard for the `generations` bucket in scripts/bench-lock.mjs: what a holder records about *why* it re-asked,
 * and the promise that recording it changes nothing else. Auto-discovered by scripts/test-all.mjs through the
 * `check-` prefix. No device, no port mapping, no network — it never calls the tool whose verbs the runner
 * scans for, so it stays an ordinary quick gate rather than joining the solo tail.
 *
 * The bucket exists because a lock record is read by whoever comes next. Two mapping buckets say what a holder
 * borrowed; a generation tag says which viewer action this holder knows it caused, so a gap in someone else's
 * log is not automatically read as a stolen screen. The vocabulary is fixed with the player side (see
 * PLAY_CAUSES) precisely so that the words in a lock record are the words after `cause=` in the app's own
 * picture line, and an audit can pin call sites against one exported list instead of trusting string literals.
 *
 * What this does NOT prove: that the player actually tags its causes (that is the player side's assertion, in
 * the app's log), or that a tag is honest — a holder can claim `audio` for anything. What is proven here is the
 * writer, the reader-visible rendering, the dedupe, and that liveness/staleness/presence are untouched.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

let fails = 0;
let ran = 0;
const ok = (name, pass, detail = '') => {
  ran++;
  if (!pass) fails++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail.split('\n').slice(0, 6).join('\n      ')}` : ''}`);
};

// A private lock directory, set before the import: LOCK_DIR is computed once at module load, so a gate that
// shares the real one would either collide with whoever holds the bench right now or be skipped as contention.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-lock-generations-'));
process.env.SCENIX_BENCH_LOCK_DIR = dir;
const { acquire, holders, PLAY_CAUSES } = await import('./bench-lock.mjs');

const SERIAL = ' generations-probe'.trim().replace(/ /g, '-'); // not a real target on any of these boxes
const { handle } = acquire(SERIAL, { label: 'generations-probe', waitMs: 1500 });
const heldAt = Date.now();

ok('the cause vocabulary is one exported list, not a string each script invents',
  Array.isArray(PLAY_CAUSES) && JSON.stringify(PLAY_CAUSES) === JSON.stringify(['play', 'audio', 'source', 'live']),
  JSON.stringify(PLAY_CAUSES));

const wroteAudio = handle.noteGeneration('audio');
let rec = JSON.parse(fs.readFileSync(handle.file, 'utf8'));
ok('a holder can tag a generation it caused while it holds the serial',
  wroteAudio === true && (rec.generations || []).some((g) => g.tag === 'audio' && g.known === true),
  JSON.stringify(rec.generations));

handle.noteGeneration('audio');
rec = JSON.parse(fs.readFileSync(handle.file, 'utf8'));
ok('the same cause is recorded once per claim, so the bucket stays readable',
  (rec.generations || []).filter((g) => g.tag === 'audio').length === 1,
  `${(rec.generations || []).length} entries: ${JSON.stringify(rec.generations)}`);

handle.noteGeneration('subtitle');
rec = JSON.parse(fs.readFileSync(handle.file, 'utf8'));
ok('an unrecognised tag is still recorded and marked unknown, rather than dropped or fatal',
  (rec.generations || []).some((g) => g.tag === 'subtitle' && g.known === false),
  JSON.stringify(rec.generations));

const beforeGenerations = (rec.generations || []).length;
handle.noteReverse('tcp:8123', '8123');
rec = JSON.parse(fs.readFileSync(handle.file, 'utf8'));
ok('a generation tag does not borrow the mapping buckets, and a mapping does not rewrite the tags',
  (rec.reverses || []).some((r) => r.remote === 'tcp:8123') && (rec.generations || []).length === beforeGenerations,
  `reverses=${JSON.stringify(rec.reverses)} generations=${JSON.stringify(rec.generations)}`);

const listed = holders().find((h) => h.serial === SERIAL);
ok('liveness is untouched by the new bucket — the holder still reads live on the same rules as before',
  listed && listed.live === true && Number(listed.heartbeatAt) >= heldAt && Number(listed.acquiredAt) <= heldAt,
  `live=${listed && listed.live} acquiredAt=${listed && listed.acquiredAt} heartbeatAt=${listed && listed.heartbeatAt} heldAt=${heldAt}`);

// The reader-visible half: whatever a holder writes has to show up in the line the next harness reads.
const statusOut = execFileSync(process.execPath, [path.join(REPO, 'scripts', 'bench-lock.mjs'), 'status'], {
  cwd: REPO, env: { ...process.env, SCENIX_BENCH_LOCK_DIR: dir }, encoding: 'utf8',
});
ok('the rendered holder line carries the cause beside the mapping, which is what makes it readable in a sweep',
  /cause=audio/.test(statusOut) && /tcp:8123->8123/.test(statusOut),
  statusOut.trim().split('\n').slice(0, 4).join('\n'));

// A record written before this bucket existed must still read cleanly — locks outlive the code that wrote them
// whenever a holder is killed mid-run and its file is only swept later.
const legacyFile = path.join(dir, 'legacy-probe.lock');
fs.writeFileSync(legacyFile, JSON.stringify({
  v: 1, serial: 'legacy-probe', pid: process.pid, host: 'nowhere.invalid', label: 'legacy',
  reverses: [{ remote: 'tcp:9999', local: '9999' }], acquiredAt: Date.now(), heartbeatAt: Date.now(),
}));
let legacyNote = '';
let legacyThrew = false;
try {
  legacyNote = execFileSync(process.execPath, [path.join(REPO, 'scripts', 'bench-lock.mjs'), 'status'], {
    cwd: REPO, env: { ...process.env, SCENIX_BENCH_LOCK_DIR: dir }, encoding: 'utf8',
  });
} catch { legacyThrew = true; }
ok('a holder record with no generations key renders without an error',
  !legacyThrew && /tcp:9999->9999/.test(legacyNote) && !/cause=/.test(legacyNote.split('legacy-probe')[1] || ''),
  legacyNote.trim().split('\n').slice(0, 4).join('\n'));

// This fixture is a file this gate wrote by hand, not a holder, so it goes away before the teardown check —
// otherwise "nothing left behind" would be a claim about my own scratch file.
try { fs.unlinkSync(legacyFile); } catch { /* already swept */ }

handle.release();
const left = fs.readdirSync(dir).filter((f) => f.endsWith('.lock'));
ok('releasing still leaves nothing behind', left.length === 0, left.join(', ') || 'clean');
try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp cleanup is best-effort */ }

console.log(`\ngeneration tagging holds (${ran - fails}/${ran} of ${ran} checks)`);
process.exit(fails ? 1 : 0);
