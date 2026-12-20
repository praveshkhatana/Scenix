#!/usr/bin/env node
/*
 * hub/test/stall-startup-heal.mjs — pin the startup branch of the stall rule before anyone edits it.
 *
 * Round 126 measured a hung opening live: a source that never delivered a byte kept the viewer on a
 * counting status line while the watchdog's startup branch quietly spent its one heal underneath the
 * counted words (the count overwrote them within a second - fixed on the screen side the same night).
 * The rule in js/stall.js drove all of it untested, so "correct" was indistinguishable from
 * "accidentally right". This drives the real module against a fake clock and characterises today's
 * behaviour, including three shapes worth knowing before touching the file:
 *
 *   - the cold-copy allowance (opts.startupMs) IS consulted, per tick, and may arrive as a function
 *     (the engine passes one so auto-rotate can shorten it); inside it a total freeze decides nothing;
 *   - everMoved means "the playhead has left zero", not "it moved once": a copy sitting at 0 is
 *     excluded when watchStartup is off, and the exclusion lifts the moment real playback begins;
 *   - a heal restarts the silence window for its own attempt, so the follow-up question waits a full
 *     window after the reload rather than measuring from the original freeze.
 *
 * Plus the promises the comments make: a pause is never a stall, the reload is spent once per copy,
 * a second freeze asks the viewer, forgive() re-arms after the cooldown, and prematureEnd trusts an
 * ending only near the measured length.
 *
 *   node hub/test/stall-startup-heal.mjs
 */

import assert from 'node:assert/strict';
import {
  createWatchdog, prematureEnd, STALL_MS, HEAL_COOLDOWN_MS, HEALS_PER_COPY, TRUNCATION_GRACE_MS,
} from '../web/js/stall.js';

let clock = 1_000_000;
const now = () => clock;

function makeWatchdog(over = {}) {
  const seen = [];
  const box = { pos: 0, playing: true, ended: false };
  const wd = createWatchdog({
    state: () => ({ positionMs: box.pos, playing: box.playing, ended: box.ended }),
    heal: () => seen.push('heal'),
    onHealing: (d) => seen.push(['healing', d && d.positionMs]),
    onHealed: () => seen.push('healed'),
    onStuck: () => seen.push('stuck'),
    describe: () => ({ label: 'this copy' }),
    stallMs: 1000,
    cooldownMs: 5000,
    healsPerCopy: 1,
    startupMs: 2000,
    watchStartup: true,
    now,
    ...over,
  });
  return { wd, seen, box };
}

// 1. The engine's shape: watchStartup on, a wanted-but-buffering copy that never moved. Inside the
//    allowance nothing decides; once it expires the freeze is judged and healed once.
{
  const { wd, seen } = makeWatchdog();
  clock += 1000;
  assert.equal(wd.tick(), null, 'inside the cold-copy allowance nothing decides');
  clock += 1000;
  assert.equal(wd.tick(), 'heal', 'a never-moved buffered copy is healed once the allowance expires');
  assert.deepEqual(seen, [['healing', 0], 'heal'], 'the heal names the position it re-opens at');
}

// 2. With the startup branch off, a copy sitting at zero is excluded - forever, however long the
//    silence. The exclusion lifts only when the playhead leaves zero: that is what everMoved means.
{
  const { wd, seen, box } = makeWatchdog({ watchStartup: false });
  clock += 60000;
  assert.equal(wd.tick(), null, 'a cold copy at zero with watchStartup off is excluded');
  for (let i = 0; i < 30; i++) { clock += 1000; assert.equal(wd.tick(), null); }
  box.pos = 5000;                        // the first real second of playback ends the exclusion
  clock += 1000;
  assert.equal(wd.tick(), null, 'the move itself opens the watch, it does not judge');
  clock += 1000;
  assert.equal(wd.tick(), 'heal', 'once the playhead has left zero the rule applies without watchStartup');
  assert.deepEqual(seen, [['healing', 5000], 'heal']);
}

// 3. A pause the viewer ordered is never a stall, however long it lasts; waking starts a fresh window.
//    Built to discriminate: thirty silent seconds pass with no ticks, so a wake that inherited the
//    paused age would judge instantly instead of opening a new watch.
{
  const { wd, seen, box } = makeWatchdog();
  clock += 1000;
  wd.tick();                                      // open the watch normally
  box.playing = false;                             // the viewer pauses; their silence is not a stall
  clock += 30000;
  assert.equal(wd.tick(), null, 'a held pause decides nothing');
  box.playing = true;                              // resuming must not spend the paused age
  clock += 999;
  assert.equal(wd.tick(), null, 'the wake opens a fresh window instead of judging the paused silence');
  clock += 1000;                                   // the fresh window runs its full length
  assert.equal(wd.tick(), 'heal', 'a fresh full window after the wake, the copy is healed like any other');
}

// 4. The reload is spent once per copy, and it restarts the window for its own attempt: the follow-up
//    question waits a full window AFTER the heal, not from the original freeze.
{
  const { wd, seen } = makeWatchdog();
  clock += 1000;
  assert.equal(wd.tick(), null);                 // inside the allowance
  clock += 1000;
  assert.equal(wd.tick(), 'heal');               // one silent reload spent; window restarted here
  clock += 999;
  assert.equal(wd.tick(), null, 'the attempt gets its own full window before the question is asked');
  clock += 1;
  assert.equal(wd.tick(), 'stuck', 'a second freeze asks instead of reloading again');
  assert.equal(seen.filter((x) => x === 'heal').length, 1, 'exactly one silent reload was spent');
  assert.ok(seen.includes('stuck'));
}

// 5. forgive() re-arms the reload after the viewer chose to stay - but the cooldown still applies.
{
  const { wd, seen } = makeWatchdog();
  clock += 1000; wd.tick();
  clock += 1000; assert.equal(wd.tick(), 'heal');
  clock += 1000; assert.equal(wd.tick(), 'stuck');
  wd.forgive();
  clock += 1000;
  assert.equal(wd.tick(), 'stuck', 'inside the cooldown a forgiven copy still cannot buy a reload');
  clock += 5001;                         // past this rig's 5000ms cooldown
  assert.equal(wd.tick(), 'heal', 'once the cooldown passes the forgiven copy earns its reload back');
}

// 6. A moving playhead freezes on its own terms: one window of no movement while wanted, in this rig.
{
  const { wd, seen } = makeWatchdog();
  clock += 1000;
  assert.equal(wd.tick(), null, 'inside the allowance nothing decides');
  clock += 999;
  assert.equal(wd.tick(), null, 'one millisecond inside the allowance decides nothing');
  clock += 1;
  assert.equal(wd.tick(), 'heal', 'the frozen playhead is healed at the position it reached');
  assert.deepEqual(seen[0], ['healing', 0]);
}

// 7. The allowance is real and may arrive as a function (the engine's shape): inside it nothing
//    decides, outside it the same freeze heals on schedule, and the function is consulted per tick.
{
  const slow = makeWatchdog({ startupMs: 30000 });
  const fast = makeWatchdog({ startupMs: 0 });
  const fn = makeWatchdog({ startupMs: () => 0 });
  for (const rig of [slow, fast, fn]) rig.wd.reset();
  clock += 1000;
  slow.wd.tick(); fast.wd.tick(); fn.wd.tick();          // every watch opened at the same instant
  clock += 19000;                                         // twenty seconds of frozen silence
  assert.equal(slow.wd.tick(), null, 'inside a 30s cold-copy allowance nothing decides');
  assert.deepEqual(slow.seen, []);
  assert.equal(fast.wd.tick(), 'heal', 'with no allowance the same freeze heals on schedule');
  assert.equal(fn.wd.tick(), 'heal', 'the allowance given as a function is consulted per tick');
  clock += 30000;
  assert.equal(slow.wd.tick(), 'heal', 'once the allowance expires the same freeze heals');
}

// 8. The constants the comments promise, so a quiet edit cannot move them unnoticed.
{
  assert.equal(STALL_MS, 6000);
  assert.equal(HEAL_COOLDOWN_MS, 120000);
  assert.equal(HEALS_PER_COPY, 1);
  assert.equal(TRUNCATION_GRACE_MS, 20000);
}

// 9. An ending is believable only near the measured length.
{
  assert.equal(prematureEnd({ positionMs: 99500, durationMs: 100000 }), false, 'an ending at the length stands');
  assert.equal(prematureEnd({ positionMs: 70000, durationMs: 100000 }), true, 'far short of the length is cut off');
  assert.equal(prematureEnd({ positionMs: 5000, durationMs: 0 }), false, 'with no length there is nothing to compare');
}

console.log('PASS stall-startup-heal: allowance gate, exclusion meaning, single heal, stuck question, forgive, function-form allowance, constants, prematureEnd');
