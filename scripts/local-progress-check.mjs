/*
 * scripts/local-progress-check.mjs - characterization for the r307 browser-local resume seam.
 *
 * Pins the contract the shell-web screen now defers to, with a stubbed localStorage so node can run
 * the same module the browser loads: legacy migration, per-profile separation, the zero-position
 * write guard, the p81 backward-jump passthrough, finish-line zeroing, and clear-all. Run:
 *   node scripts/local-progress-check.mjs
 */
import assert from 'node:assert/strict';

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: (k) => { mem.delete(k); },
};

const lp = await import('../packages/shell-web/local-progress.js');
const v2 = () => JSON.parse(mem.get('scenix.progress.v2') || '{}');

/* 1. The legacy global map migrates into the first booted profile and the old key goes away. */
mem.set('scenix.progress', JSON.stringify({ t01: { ms: 42000, ts: 1 }, t02: { ms: 9000, ts: 2 } }));
assert.equal(lp.seedFor('p-aarav', 't01'), 42000);
assert.equal(lp.seedFor('p-aarav', 't02'), 9000);
assert.equal(mem.has('scenix.progress'), false, 'legacy key removed after a clean import');
assert.equal(v2()['p-aarav'].t01.positionMs, 42000);
assert.equal(v2()['p-aarav'].t01.watchedMs, 42000);

/* 2. Viewers stay apart: one profile's point is invisible to another's. */
lp.remember('p-aarav', 't03', 5000);
assert.equal(lp.seedFor('p-aarav', 't03'), 5000);
assert.equal(lp.seedFor('p-ruhi', 't03'), null, "Ruhi must not inherit Aarav's point");

/* 3. r206 guard: a zero-position write records nothing, not even an empty namespace. */
lp.remember('p-ruhi', 't04', 0);
assert.equal(lp.seedFor('p-ruhi', 't04'), null);
assert.equal(v2()['p-ruhi'], undefined, 'a rejected write must not create the namespace');

/* 4. p81 contract passes through the seam: a backward jump is stored, not clamped. */
lp.remember('p-aarav', 't01', 10000);
assert.equal(lp.seedFor('p-aarav', 't01'), 10000);

/* 5. Finish line zeroes the row: seeding stops, the record itself remains. */
lp.forget('p-aarav', 't03');
assert.equal(lp.seedFor('p-aarav', 't03'), null);
assert.ok(v2()['p-aarav'].t03, 'the zeroed row stays, per the p81 contract');

/* 6. Clear-all empties every namespace and any leftover legacy map. */
lp.remember('p-ruhi', 't05', 1500);
lp.clearAll();
assert.equal(mem.get('scenix.progress.v2'), '{}');
assert.equal(lp.seedFor('p-aarav', 't01'), null);
assert.equal(lp.seedFor('p-ruhi', 't05'), null);

console.log('PASS 6/6 - local-progress characterization holds');
