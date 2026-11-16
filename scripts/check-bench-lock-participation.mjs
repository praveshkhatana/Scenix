#!/usr/bin/env node
/*
 * Guard for one rule about shared hardware: a script that borrows something a device can only hand to one
 * process at a time has to say it borrowed it. Auto-discovered by scripts/test-all.mjs via the `check-`
 * prefix; reads source text only — no emulator, no adb, no network — so it stays in the quick tier.
 *
 * Why port mappings and not "any adb call": `adb -s <serial> reverse tcp:8123` and
 * `adb -s <serial> forward tcp:9224 …` are device-global tables with exactly one host socket per entry, and
 * they outlive the process that set them. A run that maps a port and dies leaves the next harness debugging
 * a player against a socket nobody is listening on — a failure that looks like the app under test. Merely
 * driving the screen (taps, keyevents, screenshots) collides too, but it collides visibly: two agents
 * pressing keys produce verdicts nobody believes, whereas a stale mapping produces numbers that look fine.
 * So the mappings are what this gate insists on claiming, and everything else that touches a device is
 * reported as backlog rather than asserted — lead's decision of 2026-11-16 was to wire the sweeps that hold
 * a mapping first, because that is where the interference was actually measured.
 *
 * What this does NOT prove: that the claim is honoured by a peer who never calls the helper (a lock binds
 * cooperating holders only), or that a claimed run kept the serial for its whole life. Both are runtime
 * facts; scripts/audio-pref-proof.mjs prints the holder line and scripts/bench-lock.mjs `status` shows who
 * holds what right now.
 */
import fs from 'node:fs';
import path from 'node:path';
import { adbTouchingScripts } from './bench-lock.mjs';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

let fails = 0;
let ran = 0;
const ok = (name, pass, detail = '') => {
  ran++;
  if (!pass) fails++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '\n      ' + detail.split('\n').slice(0, 6).join('\n      ') : ''}`);
};

const read = (rel) => { try { return fs.readFileSync(path.join(REPO, rel), 'utf8'); } catch { return ''; } };
// A mapping call site, not a mention. Two conditions, both learned the hard way in the first version of this
// gate: the verb and the port have to share a line, AND that line has to carry an actual adb invocation. The
// first draft matched its own regex literal (`/\b(reverse|forward)\b…tcp:/`) and bench-lock's usage string,
// then demanded that a source-reading gate and the arbiter claim a serial — a gate with no device in sight.
const mapsPort = (text) => text.split('\n')
  .filter((l) => /\b(reverse|forward)\b[^\n]*tcp:/.test(l) && /\badb\b|adb\s*\(/.test(l))
  .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
// The arbiter records other people's mappings; it owns none. It appears in the driver roster because its help
// text names adb commands, which is exactly the confusion the filter above exists to prevent.
const ARBITER = 'scripts/bench-lock.mjs';
// This gate is also not a driver, and it has to say so explicitly: the line of code that *detects* a mapping
// is itself a line containing an adb verb, a port and the word adb, so the detector matches its own source.
const SELF = 'scripts/check-bench-lock-participation.mjs';

const drivers = adbTouchingScripts(['scripts', 'hub/test'], REPO);
ok('the roster of device drivers comes from the runner’s own scanner, not a hand-kept list here',
  drivers.length > 0 && typeof adbTouchingScripts === 'function',
  drivers.join(', '));

const mappers = drivers.filter((rel) => rel !== ARBITER && rel !== SELF && mapsPort(read(rel)).length > 0);
ok('something in the repo does hold a device-global port mapping, so this gate is not guarding an empty set',
  mappers.length >= 2,
  mappers.map((m) => `${m} (${mapsPort(read(m)).length} mapping line(s))`).join(', ') || 'none found');

for (const rel of mappers) {
  const text = read(rel);
  const base = path.basename(rel);
  ok(`${base} claims the serial it drives`,
    /from '\.\/bench-lock\.mjs'|require\(.*bench-lock/.test(text) && /\bacquire\(/.test(text),
    mapsPort(read(rel)).slice(0, 3).join('\n'));
  ok(`${base} registers the mapping it owns, so a reader of the lock can see which port would be left dangling`,
    /\bnoteReverse\(/.test(text) || /\bnoteForward\(/.test(text),
    mapsPort(read(rel)).slice(0, 3).join('\n'));
  ok(`${base} tears the mapping down before it gives up the claim`,
    /\.release\(\)/.test(text) && /(reverse|forward)['\"`, ]+--remove/.test(text) &&
    (() => {
      const lines = text.split('\n');
      const removeAt = Math.max(...lines.map((l, i) => (/(reverse|forward)['\"`, ]+--remove/.test(l) ? i : -1)));
      const releaseAt = Math.max(...lines.map((l, i) => (/\.release\(\)/.test(l) ? i : -1)));
      // The ordering that matters: the mapping goes first, then the claim, so a peer never sees a free serial
      // whose port is still pointed at this run’s dying server.
      return releaseAt >= removeAt;
    })(),
    text.split('\n').map((l, i) => (/(reverse|forward)['\"`, ]+--remove|\.release\(\)/.test(l) ? `${base}:${i + 1}: ${l.trim()}` : ''))
      .filter(Boolean).slice(0, 4).join('\n'));
  ok(`${base} names who holds the bench before waiting, so queueing is not mistaken for a hang`,
    /peek\(/.test(text) && /waiting up to/.test(text),
    text.split('\n').filter((l) => /peek\(|waiting up to/.test(l)).slice(0, 3).join('\n'));
}

// Reported, not asserted: scripts that drive the screen without claiming the serial. Lead’s decision was to
// wire the two sweeps that hold a mapping and leave the rest until asked, so a new driver shows up here as a
// name instead of turning this gate red on somebody else’s schedule.
const claimable = drivers.filter((rel) => rel !== ARBITER && rel !== SELF);
const unclaimed = claimable.filter((rel) => !/\bacquire\(/.test(read(rel)) && !/bench-lock/.test(read(rel)));
console.log(`\ndrives a device without claiming the serial (${unclaimed.length}): ${unclaimed.join(', ') || 'none'}`);
console.log(`knows about the lock (imports or calls it) (${claimable.length - unclaimed.length}): ` +
  claimable.filter((rel) => !unclaimed.includes(rel)).join(', ') + ` (plus the arbiter itself, ${ARBITER})`);

console.log(fails ? `\n${fails} check(s) failed` : `\nbench claims hold (${ran} checks)`);
process.exitCode = fails ? 1 : 0;
