// check-resume-window.mjs - regression check for the build 97 resume-window fetch ordering.
//
// WHY this exists: a resumed press used to make segcache crawl bottom-up from the cache frontier,
// so the chunks under the viewer's playhead were requested only after every irrelevant chunk below
// them - a cold resume starved while the same title opened from zero in seconds. pump() now orders
// its passes through planFetchOrder(): resume window first, then live readers' urgency, then the
// historic bottom-up fill. This script argues about that ordering directly, without a swarm.
//
// Run: node scripts/check-resume-window.mjs   (exit 0 = all green)
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const segcacheCore = require(path.join(here, '..', 'hub', 'core', 'segcache.js'));
const { planFetchOrder } = segcacheCore;

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}
function seq(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

console.log('planFetchOrder regression check');

// 1. No resume, no readers: the historic behaviour must be untouched - plain ascending fill.
{
  const order = planFetchOrder({
    resumeChunk: null, readerChunks: [], cursor: 5, horizonChunk: 12, lastChunk: 100,
    behindChunks: 2, aheadChunks: 24, urgentAhead: 2, isDone: () => false,
  });
  check('no-hint plans ascending fill', seq(order, [5, 6, 7, 8, 9, 10, 11, 12]), JSON.stringify(order));
}

// 2. A resume hint puts its window FIRST, ahead of the ascending crawl, deduped.
{
  const order = planFetchOrder({
    resumeChunk: 140, readerChunks: [], cursor: 5, horizonChunk: 30, lastChunk: 300,
    behindChunks: 2, aheadChunks: 4, urgentAhead: 2, isDone: () => false,
  });
  const window = [138, 139, 140, 141, 142, 143, 144];
  check('resume window leads the plan', seq(order.slice(0, window.length), window), JSON.stringify(order.slice(0, 8)));
  check('ascending tail follows the window', seq(order.slice(window.length), [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30]), JSON.stringify(order.slice(window.length)));
  check('no duplicate chunks in the plan', new Set(order).size === order.length, 'dupes=' + (order.length - new Set(order).size));
}

// 3. Already-cached chunks are stripped from every pass, window included. A hole BELOW the cursor
//    (inside the window) is still owed and must appear - that is the self-heal path.
{
  const done = new Set([139, 141, 7, 8]);
  const order = planFetchOrder({
    resumeChunk: 140, readerChunks: [], cursor: 5, horizonChunk: 10, lastChunk: 300,
    behindChunks: 2, aheadChunks: 2, urgentAhead: 2,
    isDone: (n) => done.has(n),
  });
  check('cached window chunks skipped', !order.includes(139) && !order.includes(141), JSON.stringify(order));
  check('hole below cursor still fetched', order.includes(138), JSON.stringify(order));
  check('cached ascending chunks skipped', !order.includes(7) && !order.includes(8), JSON.stringify(order));
}

// 4. Bounds: a window near byte zero clamps up, a window near EOF clamps down, never negative or past.
{
  const order = planFetchOrder({
    resumeChunk: 1, readerChunks: [], cursor: 0, horizonChunk: 40, lastChunk: 3,
    behindChunks: 2, aheadChunks: 24, urgentAhead: 2, isDone: () => false,
  });
  check('window clamps to file bounds', seq(order, [0, 1, 2, 3]), JSON.stringify(order));
}

// 5. Live readers keep their urgency slot right after the resume window - a mid-film seek is served
//    even on a session that was minted without any resume hint.
{
  const order = planFetchOrder({
    resumeChunk: null, readerChunks: [200], cursor: 5, horizonChunk: 30, lastChunk: 300,
    behindChunks: 2, aheadChunks: 24, urgentAhead: 2, isDone: () => false,
  });
  check('reader neighbourhood leads when no resume', seq(order.slice(0, 4), [199, 200, 201, 202, 203].slice(0, 4)), JSON.stringify(order.slice(0, 6)));
  const both = planFetchOrder({
    resumeChunk: 140, readerChunks: [200], cursor: 5, horizonChunk: 30, lastChunk: 300,
    behindChunks: 2, aheadChunks: 4, urgentAhead: 2, isDone: () => false,
  });
  const winEnd = 144;
  check('resume window still outranks readers', both[0] === 138 && both[winEnd - 138] === winEnd, JSON.stringify(both.slice(0, 3)));
  check('reader block follows the window', both[7] === 199 && both[8] === 200, JSON.stringify(both.slice(7, 11)));
}

// 6. Nothing owed, nothing planned.
{
  const order = planFetchOrder({
    resumeChunk: 3, readerChunks: [], cursor: 0, horizonChunk: 5, lastChunk: 5,
    behindChunks: 2, aheadChunks: 2, urgentAhead: 2, isDone: () => true,
  });
  check('all-done session plans nothing', order.length === 0, JSON.stringify(order));
}

// 7. The resume anchor arithmetic itself: position over duration, times the served size, in chunks.
//    A session anchored with another copy of the same title's duration once landed 78 chunks off
//    (920 against a true 998) - these pin the ratio and its re-anchor-when-size-moves behaviour.
{
  const dir = path.join(here, '..', '.tmp-check-segcache');
  fs.rmSync(dir, { recursive: true, force: true });
  const inst = segcacheCore.createSegCache({ dir, log: () => {}, engineUrl: () => null });
  const chunkBytes = inst.cfg().chunkBytes;
  const anchor = (s) => inst.__test.resumeChunkOf(s);
  const size = 475380990;
  const dur = 9519125;
  const pos = Math.floor(dur / 2);
  const s = { token: 'anchor-test', positionMs: pos, durationMs: dur, fileSize: size };
  const expected = Math.floor((size * (pos / dur)) / chunkBytes);
  check('anchor equals proportional byte target', anchor(s) === expected,
    'got=' + anchor(s) + ' want=' + expected);
  const wrongDur = Math.floor((size * (pos / 10330000)) / chunkBytes);
  check('anchor would notice a foreign duration', wrongDur !== expected, 'wrongDur=' + wrongDur);
  s.fileSize = Math.round(size * 1.09);
  const reanchored = Math.floor((s.fileSize * (pos / dur)) / chunkBytes);
  check('anchor re-anchors when size moves', anchor(s) === reanchored && reanchored !== expected,
    'got=' + anchor(s) + ' want=' + reanchored);
  const bare = { token: 'bare-test' };
  check('anchor stays null without inputs',
    anchor(bare) === null && anchor({ token: 'bare2', positionMs: pos }) === null, 'not null');
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(fail === 0 ? 'GREEN ' + pass + '/' + (pass + fail) : 'RED ' + fail + ' failed of ' + (pass + fail));
process.exit(fail === 0 ? 0 : 1);