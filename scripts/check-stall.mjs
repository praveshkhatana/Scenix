#!/usr/bin/env node
/**
 * scripts/check-stall.mjs — is the freeze rule right?
 *
 * web/js/stall.js decides when a stream that stopped moving gets one silent reload and when the viewer is
 * asked instead. Those are timing rules, and waiting six minutes on a television to find out whether they are
 * right is no way to test them, so this drives the module with a clock it controls: a playhead that advances,
 * one that stops, a reload that works, a reload that does not, and the two-minute gap between attempts.
 *
 *   node scripts/check-stall.mjs
 */

import { readFile } from 'node:fs/promises';

/* The rule lives in one file that the browser also loads, so this reads that exact text rather than a copy
   that could drift. The module is deliberately free of imports, which is what lets it be evaluated here. */
const src = await readFile(new URL('../hub/web/js/stall.js', import.meta.url), 'utf8');
const { createWatchdog, prematureEnd, TRUNCATION_GRACE_MS } =
  await import('data:text/javascript,' + encodeURIComponent(src));

let clock = 0;
const now = () => clock;
const fails = [];

/* A check's value may be computed lazily, so the wrapper calls it here rather than letting a function
   travel into the comparison: a function compared to itself always matched, and twenty checks passed
   without ever running their bodies. */
function check(name, got, want) {
  let value = got;
  try {
    if (typeof value === 'function') value = value();
    const ok = JSON.stringify(value) === JSON.stringify(want);
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name.padEnd(52)} ${JSON.stringify(value)}`);
    if (!ok) fails.push(`${name}: wanted ${JSON.stringify(want)}, got ${JSON.stringify(value)}`);
  } catch (e) {
    console.log(`FAIL  ${name.padEnd(52)} threw ${e.message}`);
    fails.push(`${name}: threw ${e.message}`);
  }
}

/** The assertion the lazy checks above lean on: a lie caught here names itself. */
function assert(ok, msg) {
  if (!ok) throw new Error(msg || 'assertion failed');
}

/** A player we can push around: the playhead only moves when the scenario says so. */
function scenario() {
  const st = { positionMs: 0, playing: true, ended: false };
  const seen = { healing: [], healed: 0, stuck: [] };
  let reloads = 0;
  const wd = createWatchdog({
    state: () => st,
    now,
    heal: () => { reloads++; },
    onHealing: (d) => seen.healing.push(d.positionMs),
    onHealed: () => { seen.healed++; },
    describe: () => ({ label: 'Copy A', alternates: 2 }),
    onStuck: (d) => seen.stuck.push(d),
  });
  return { st, seen, wd, reloads: () => reloads, advance: (ms) => { st.positionMs += ms; } };
}

// A film that is simply playing is never interrupted.
{
  clock = 0;
  const s = scenario();
  for (let i = 0; i < 30; i++) { clock += 1000; s.advance(1000); s.wd.tick(); }
  check('playing film gets no reload', [s.reloads(), s.seen.healing.length], [0, 0]);
}

// Pausing is not a stall, however long the pause.
{
  clock = 0;
  const s = scenario();
  s.st.playing = false;
  for (let i = 0; i < 60; i++) { clock += 1000; s.wd.tick(); }
  check('a held pause gets no reload', [s.reloads(), s.seen.stuck.length], [0, 0]);
}

// Under six seconds of nothing, the rule waits; at six it spends exactly one silent reload.
{
  clock = 0;
  const s = scenario();
  s.advance(5000);
  // The first look at the playhead is movement, so the silence is measured from that moment on.
  clock += 5000; s.wd.tick();
  check('five seconds of silence is not yet a stall', s.reloads(), 0);
  clock += 6000; s.wd.tick();
  check('six seconds of silence reopens the copy', [s.reloads(), s.seen.healing], [1, [5000]]);
  // And it does not reload again on every following tick while it waits to see whether that worked.
  clock += 3000; s.wd.tick();
  clock += 3000; s.wd.tick();
  check('one reload, then patience', s.reloads(), 1);
}

// The playhead moving proves the reload worked, once and only once.
{
  clock = 0;
  const s = scenario();
  s.advance(10000);
  for (let i = 0; i < 8; i++) { clock += 1000; s.wd.tick(); }
  check('reload spent before asking', [s.reloads(), s.seen.stuck.length], [1, 0]);
  s.advance(700);
  s.wd.tick();
  check('the recovery is reported once', s.seen.healed, 1);
  s.advance(700);
  s.wd.tick();
  check('and not again', s.seen.healed, 1);
}

// A reload that produced nothing: the second freeze is the viewer's decision, with what else exists named.
{
  clock = 0;
  const s = scenario();
  s.advance(20000);
  for (let i = 0; i < 8; i++) { clock += 1000; s.wd.tick(); }
  check('first freeze handled silently', [s.reloads(), s.seen.stuck.length], [1, 0]);
  for (let i = 0; i < 30; i++) { clock += 1000; s.wd.tick(); }
  check('second freeze asks the viewer', s.seen.stuck, [{ label: 'Copy A', alternates: 2 }]);
  // Asking twice in a row would be nagging.
  for (let i = 0; i < 60; i++) { clock += 1000; s.wd.tick(); }
  check('the question is asked once per copy', s.seen.stuck.length, 1);
}

// Two minutes of grace before another reload is spent on a slow line.
{
  clock = 0;
  const s = scenario();
  s.advance(30000);
  for (let i = 0; i < 8; i++) { clock += 1000; s.wd.tick(); }        // reload #1
  s.advance(500); for (let i = 0; i < 70; i++) { clock += 1000; s.advance(1000); s.wd.tick(); } // 70s of slow
  s.advance(0);
  for (let i = 0; i < 10; i++) { clock += 1000; s.wd.tick(); }       // now frozen again
  check('a fresh freeze inside the cooldown asks rather than reloads', [s.reloads(), s.seen.stuck.length], [1, 1]);
}

// The viewer chose "keep watching": that copy earns another reload after the cooldown.
{
  clock = 0;
  const s = scenario();
  s.advance(40000);
  for (let i = 0; i < 8; i++) { clock += 1000; s.wd.tick(); }
  s.wd.forgive();
  clock += 130000;
  for (let i = 0; i < 10; i++) { clock += 1000; s.wd.tick(); }
  check('staying with a stalled copy spends a second reload', s.reloads(), 2);
}

// A different copy resets everything: it has not stalled yet.
{
  clock = 0;
  const s = scenario();
  s.advance(50000);
  for (let i = 0; i < 20; i++) { clock += 1000; s.wd.tick(); }       // reload + question spent on copy A
  s.wd.reset();
  s.advance(60000);
  for (let i = 0; i < 10; i++) { clock += 1000; s.advance(1000); s.wd.tick(); }
  check('a new copy starts clean', s.seen.stuck.length, 1);
  s.advance(0);
  for (let i = 0; i < 8; i++) { clock += 1000; s.wd.tick(); }
  check('and gets its own reload', s.reloads(), 2);
}

/* ---- an ending that arrived too early is a stall, not an ending ---- */

check('a copy that stops long before its own length is cut off, not finished', () =>
  assert(prematureEnd({ positionMs: 87000, durationMs: 8880000 }) === true, 'truncation missed'));
check('a copy that reaches its real length is allowed to end', () =>
  assert(prematureEnd({ positionMs: 8879000, durationMs: 8880000 }) === false, 'real ending hijacked'));
check('the last few seconds still count as finishing', () =>
  assert(prematureEnd({ positionMs: 8880000 - TRUNCATION_GRACE_MS + 1000, durationMs: 8880000 }) === false,
    'grace ignored'));
check('a live channel with no measured length is believed', () =>
  assert(prematureEnd({ positionMs: 42000, durationMs: 0 }) === false, 'invented a stall out of live tv'));
check('an unprobed file is not called truncated', () =>
  assert(prematureEnd({ positionMs: 5000, durationMs: null }) === false, 'missing length treated as length'));

/* ---- the same patience for both routes ---- */

check('Auto can leave a silent copy before the first frame, including time zero', () => {
  for (const positionMs of [0, 6003375]) {
    let time = 0;
    let attempts = 0;
    const w = createWatchdog({
      state: () => ({ playing: true, positionMs }), now: () => time,
      startupMs: () => 8000, watchStartup: true, heal: () => { attempts++; },
    });
    w.tick();
    time = 7999;
    assert(w.tick() === null, 'startup grace was ignored');
    time = 8000;
    assert(w.tick() === 'heal', 'a copy without a first frame was never retried');
    time = 9000;
    w.tick();
    assert(attempts === 1, 'a pending recovery was duplicated');
  }
});

/* The four routes below all funnel through decide(), so each is driven here exactly as a television
   would drive it: an early ending arrives by force(), a clock freeze by the tick timer. */

// An announced end that arrived too early buys the same single reload the clock would have spent.
{
  clock = 0;
  const s = scenario();
  check('an early ending spends the silent reload', s.wd.force(), 'heal');
  check('and it really re-opened the copy', s.reloads(), 1);
}

// A second announcement on the same copy is a question, not another reload - but only once the first
// reload has been allowed to land or fail, never stacked on top of one still in flight.
{
  clock = 0;
  const s = scenario();
  s.wd.force();                       // heal #1, pending
  check('a reload already in flight is not stacked by an early ending', s.wd.force(), null);
  s.advance(700); s.wd.tick();        // the playhead moved: the reload landed
  check('a second early ending asks instead of reloading again', s.wd.force(), 'stuck');
  check('spent more than one reload on one copy', s.reloads(), 1);
}

// A freeze the clock found first cannot buy a second reload through a later announcement.
{
  clock = 0;
  const s = scenario();
  s.advance(60000);
  for (let i = 0; i < 8; i++) { clock += 1000; s.wd.tick(); } // clock route: heal #1 lands here
  s.advance(700); s.wd.tick();        // it landed
  check('a freeze found by the clock cannot buy a second reload via an early ending', s.wd.force(), 'stuck');
  check('both routes stayed on one reload', s.reloads(), 1);
}

/* ---- waking from a pause is a new watch, not a continuation of one ---- */

// Two minutes held still leaves the silence measured before the pause untouched. When play returns onto
// a cold buffer, the rule must give that buffer its own window instead of judging an instant freeze.
{
  clock = 0;
  const s = scenario();
  s.advance(10000);
  for (let i = 0; i < 10; i++) { clock += 1000; s.advance(1000); s.wd.tick(); }
  s.st.playing = false;                                  // the viewer stops the picture
  for (let i = 0; i < 120; i++) { clock += 1000; s.wd.tick(); }
  s.st.playing = true;                                   // ...two minutes later, back
  s.wd.tick();                                           // first tick of the resumed watch: nothing yet
  check('resuming does not judge an instant freeze', [s.reloads(), s.seen.stuck.length], [0, 0]);
  clock += 6000; s.wd.tick();
  check('but a freeze six seconds into the resume still heals', [s.reloads(), s.seen.stuck.length], [1, 0]);
}

console.log(fails.length ? `\n${fails.length} check(s) failed:\n  ${fails.join('\n  ')}` : '\nall stall checks passed');
process.exit(fails.length ? 1 : 0);
