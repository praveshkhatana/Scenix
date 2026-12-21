#!/usr/bin/env node
/*
 * hub/test/slowpacks-summary.mjs — pin the recent-slow-screen ledger before anyone edits its bound or
 * its sanitising. Round 140 gave /healthz a `slowScreens` block so an operator can ask the running hub
 * which shelves cost them skeletons without tailing a log file; the home pack writes to this ledger from
 * the same trigger as its HOME PACK log line, so the two sinks can never disagree. What is pinned here:
 *
 *   - an empty ledger answers with an honest zero list, not a missing field;
 *   - entries come back newest first, because "what just happened" is the only question worth answering;
 *   - the bound holds no matter how many builds pile up: a hub runs for weeks and only recent evenings
 *     are actionable;
 *   - nonsense in the measurements (negative, non-finite, unnamed legs) never reaches the body, and one
 *     screen cannot list more legs than were ever worth attributing;
 *   - the summary hands out clones, so a consumer editing what it was given cannot rewrite history.
 *
 *   node hub/test/slowpacks-summary.mjs
 */

import assert from 'node:assert/strict';
import slowpacks from '../core/slowpacks.js';

// 1. Before any slow build exists the answer is an empty list with an honest count.
{
  slowpacks.reset();
  const s = slowpacks.summary();
  assert.equal(s.kept, 0, 'a hub that never saw a slow build reports zero screens');
  assert.deepEqual(s.recent, [], 'the empty ledger has no entries');
}

// 2. Newest first: the last measured screen is the first thing an operator reads.
{
  slowpacks.reset();
  slowpacks.noteScreen(900, [{ id: 'old-row', ms: 850 }]);
  slowpacks.noteScreen(1400, [{ id: 'new-row', ms: 1300 }]);
  const s = slowpacks.summary();
  assert.equal(s.kept, 2, 'both screens are on the books');
  assert.equal(s.recent[0].totalMs, 1400, 'the newest screen leads the ledger');
  assert.equal(s.recent[0].rows[0].id, 'new-row', 'its own legs travel with it');
  assert.equal(s.recent[1].totalMs, 900, 'the older screen follows behind');
}

// 3. The bound holds under a storm of slow builds.
{
  slowpacks.reset();
  for (let i = 0; i < 10; i++) slowpacks.noteScreen(1000 + i, [{ id: 'row-' + i, ms: 900 + i }]);
  const s = slowpacks.summary();
  assert.equal(s.kept, slowpacks.KEEP, 'the ledger keeps exactly its bounded count');
  assert.equal(s.recent.length, slowpacks.KEEP, 'the exposed list matches the bound');
  assert.equal(s.recent[0].totalMs, 1009, 'the storm ends with the most recent build leading');
  assert.equal(s.recent[s.recent.length - 1].totalMs, 1002, 'the oldest survivors stay, the rest fall off');
}

// 4. Nonsense measurements never reach the health body, and leg lists stay capped.
{
  slowpacks.reset();
  slowpacks.noteScreen(-5, [
    { id: 'good', ms: 1200 },
    { id: 'neg', ms: -3 },
    { id: 'nan', ms: Number.NaN },
    { id: '', ms: 500 },
    null,
  ]);
  let s = slowpacks.summary();
  assert.equal(s.recent[0].totalMs, null, 'a negative total is reported as unknown, never as fast');
  assert.deepEqual(s.recent[0].rows.map((r) => r.id), ['good'], 'only named legs with real millisequeonds survive');
  const fat = [];
  for (let i = 0; i < 30; i++) fat.push({ id: 'leg-' + i, ms: i + 1 });
  slowpacks.noteScreen(5000, fat);
  s = slowpacks.summary();
  assert.equal(s.recent[0].rows.length, slowpacks.ROW_CAP, 'one screen lists at most its cap of legs');
}

// 5. Clones out: mutating a delivered summary cannot rewrite the ledger.
{
  slowpacks.reset();
  slowpacks.noteScreen(2000, [{ id: 'shelf', ms: 1900 }]);
  const s = slowpacks.summary();
  s.recent[0].totalMs = 7;
  s.recent[0].rows[0].id = 'hacked';
  s.recent.push({ bogus: true });
  const again = slowpacks.summary();
  assert.equal(again.recent[0].totalMs, 2000, 'the ledger ignores edits made through a handed-out copy');
  assert.equal(again.recent[0].rows[0].id, 'shelf', 'so do its legs');
  assert.equal(again.recent.length, 1, 'and its length');
}

console.log('slowpacks: all characterization cases pass');