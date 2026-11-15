#!/usr/bin/env node
/*
 * check-shelf-recycling — the standing guard for how Home's rails recycle their tiles.
 *
 * The panel measurement behind these rules (BRAVIA VU1, Android 11, 1080p60): one shelf tile cost
 * 25-132 ms to construct, and a shelf appearing on screen means seven of them back to back inside
 * one frame. The fix is not a faster tile builder, it is building each tile once and handing it back:
 * one adapter per rail holder instead of one per bind, one shared tile pool across the rails instead
 * of one pool per rail, and a view type that describes the whole tile shape so a shared pool can
 * never hand a ranked numeral to a poster row.
 *
 * Those properties live in code a later edit can quietly undo — a second `ShelfAdapter(` in a bind
 * path, a per-rail pool, a duplicated bit mask — and nothing short of a device run notices. This
 * script reads the two files and fails loudly instead. No dependencies, no build, runs anywhere.
 *
 *   node scripts/check-shelf-recycling.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = 'app/src/main/java/com/scenix/tv';

function read(rel) {
  try { return readFileSync(join(ROOT, rel), 'utf8'); }
  catch (e) { fail(`${rel} is missing — this guard has drifted from the app`); return ''; }
}

const failures = [];
function ok(name) { console.log(`  ok    ${name}`); }
function fail(name) { console.log(`  FAIL  ${name}`); failures.push(name); }
function check(cond, name) { cond ? ok(name) : fail(name); return cond; }

const browse = read(`${SRC}/BrowseActivity.kt`);
const shelf = read(`${SRC}/ShelfAdapter.kt`);

console.log('shelf recycling guards');

/* ---- one adapter per rail holder, not one per bind ------------------------------------- */
// A bind that constructs an adapter throws away the rail's layout and every tile it had recycled.
check(/val cards = holder\.cards\?\.takeUnless \{ noRecycle \}/.test(browse) &&
      /\?: ShelfAdapter\(/.test(browse),
  'a rail keeps its ShelfAdapter across binds; only the norecycle ablation discards it');
check(!/^\s*val cards = ShelfAdapter\(/m.test(browse),
  'no unconditional ShelfAdapter construction inside the bind path');
const attaches = browse.split('\n').filter((l) => /\.rail\.adapter\s*=/.test(l));
check(attaches.length === 1,
  `the rail is handed an adapter exactly once (found ${attaches.length})`);
check(/var cards: ShelfAdapter\? = null/.test(browse),
  'ShelfHolder owns its rail adapter for the life of the holder');

/* ---- one shared tile pool across rails ------------------------------------------------ */
check(/private val railPool = RecyclerView\.RecycledViewPool\(\)/.test(browse),
  'Home declares a single RecycledViewPool for its rails');
const poolSets = browse.split('\n').filter((l) => /setRecycledViewPool\(railPool\)/.test(l));
check(poolSets.length === 1,
  `every rail joins that one pool (found ${poolSets.length} wiring sites)`);
const deepCaps = [...browse.matchAll(/setMaxRecycledViews\(([\s\S]{0,120}?)\)/g)].map((m) => m[1]);
check(deepCaps.every((c) => !/\b2[0-9]\b(?!\s*else)/.test(c) || /noRecycle/.test(c)),
  'no rail keeps a private 20-deep pool outside the norecycle ablation (heap on a 2 GB panel)');

/* ---- the pre-fix behaviour is an ablation, never the default -------------------------- */
check(/private val noRecycle: Boolean = PerfProbe\.ablate\("norecycle"\)/.test(browse),
  'the per-bind adapter is reachable only as debug.scenix.abl=norecycle, off by default');
check(/if \(!noRecycle(?: && !ownPool)?\) setRecycledViewPool\(railPool\)/.test(browse),
  'every rail joins the shared tile pool unless that ablation is armed');

/* ---- the page behind the rails is one stable object ----------------------------------- */
const hosts = browse.split('\n').filter((l) => /object : ShelfHost \{/.test(l));
check(hosts.length === 1,
  `one ShelfHost serves every rail (found ${hosts.length}; a per-bind host allocates ten closures)`);

/* ---- a tile's view type describes its whole shape ------------------------------------- */
// Sharing a pool is only safe while equal shapes give equal types; the mask must exist in one place.
check(/ShelfShape\.viewType\(shape\(\)\)/.test(shelf),
  'the tile view type comes from ShelfShape, the single definition');
check(!/if \(poster\) 1 else 0/.test(shelf),
  'the shape bit mask is not duplicated inside ShelfAdapter');
check(/fun bindRow\(next: BrowseRow\)/.test(shelf) && /fun currentRow\(\): BrowseRow/.test(shelf),
  'a rail can be re-pointed at another shelf without being rebuilt');
check(!/private val (style|featured|landscape|poster|ranked|seeAll|shown)\b/.test(shelf),
  'row-derived adapter state is mutable, so it can actually be rebound');

/* ---- cache depth stays bounded -------------------------------------------------------- */
// The shipped depth is the last number in the call: `ablateInt("railcache", if (noRecycle) 16 else 4)`
// builds 4 tiles ahead of the viewport; the ablation branches are what the measurement harness dials.
const argAt = (src, openIdx) => {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')') { depth--; if (depth === 0) return src.slice(openIdx + 1, i); }
  }
  return '';
};
const caches = [...browse.matchAll(/setItemViewCacheSize\(/g)]
  .map((m) => argAt(browse, m.index + 'setItemViewCacheSize'.length))
  .map((expr) => {
    const nums = expr.match(/\d+/g);
    return nums ? parseInt(nums[nums.length - 1], 10) : NaN;
  })
  .filter((n) => Number.isFinite(n));
check(caches.length >= 2 && caches.every((c) => c <= 24),
  `view caches stay within a bounded depth (${caches.join(', ') || 'none found'})`);

console.log(failures.length ? `\n${failures.length} guard(s) FAILED` : '\nall guards hold');
process.exit(failures.length ? 1 : 0);
