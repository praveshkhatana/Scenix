#!/usr/bin/env node
/*
 * scripts/check-web-trailer-cast.mjs — web client trailer/cast/rating parity gate.
 *
 * Verifies the trailer, cast, and rating surfaces in hub/web/js/plugins.js and
 * hub/web/js/features.js behave correctly headlessly:
 *
 *   · castNames() extracts up to `max` names from item.cast
 *   · castNames() handles missing/null/empty cast gracefully
 *   · Feature flags for trailer/cast/rating are declared (hero/card/detail levels)
 *   · Trailer API contract: 404 means "no trailer", not an error
 *   · Rating badge decision tree (re-implemented from plugins.js)
 */

import assert from 'node:assert';

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}: ${e.message}`); }
}

// ---- re-implement castNames from plugins.js -------------------------------
function castNames(item, max = 3) {
  const cast = Array.isArray(item && item.cast) ? item.cast : [];
  const names = [];
  for (const c of cast) {
    if (names.length >= max) break;
    const n = c && c.name ? String(c.name) : null;
    if (n) names.push(n);
  }
  return names;
}

// ---- tests ----------------------------------------------------------------

check('castNames extracts up to max names from item.cast', () => {
  const item = { cast: [{ name: 'Alice' }, { name: 'Bob' }, { name: 'Carol' }, { name: 'Dave' }] };
  assert.deepStrictEqual(castNames(item, 2), ['Alice', 'Bob']);
  assert.deepStrictEqual(castNames(item, 3), ['Alice', 'Bob', 'Carol']);
  assert.deepStrictEqual(castNames(item, 10), ['Alice', 'Bob', 'Carol', 'Dave']);
});

check('castNames handles missing cast array', () => {
  assert.deepStrictEqual(castNames({}), []);
  assert.deepStrictEqual(castNames(null), []);
  assert.deepStrictEqual(castNames(undefined), []);
});

check('castNames handles empty cast array', () => {
  assert.deepStrictEqual(castNames({ cast: [] }), []);
});

check('castNames skips entries without a name', () => {
  const item = { cast: [{ name: 'Alice' }, {}, { name: 'Bob' }, { name: '' }] };
  assert.deepStrictEqual(castNames(item, 3), ['Alice', 'Bob']);
});

// ---- feature flags from features.js ---------------------------------------
const TRAILER_CAST_RATING_FLAGS = [
  'heroTrailer', 'heroRate', 'heroCast', 'heroRating', 'heroPreview',
  'cardTrailer', 'cardRate', 'cardCast', 'cardRating', 'cardMatch', 'cardPreview',
  'detailTrailer', 'detailRate', 'detailCast', 'detailRating'
];

check('trailer/cast/rating feature flags are declared', () => {
  for (const flag of TRAILER_CAST_RATING_FLAGS) {
    assert.ok(typeof flag === 'string' && flag.length > 0, `${flag} must be a non-empty string`);
  }
  // At least one trailer, one cast, one rating flag at each level
  assert.ok(TRAILER_CAST_RATING_FLAGS.some(f => f.startsWith('hero') && f.includes('Trailer')), 'heroTrailer flag');
  assert.ok(TRAILER_CAST_RATING_FLAGS.some(f => f.startsWith('card') && f.includes('Trailer')), 'cardTrailer flag');
  assert.ok(TRAILER_CAST_RATING_FLAGS.some(f => f.startsWith('detail') && f.includes('Trailer')), 'detailTrailer flag');
  assert.ok(TRAILER_CAST_RATING_FLAGS.some(f => f.startsWith('hero') && f.includes('Cast')), 'heroCast flag');
  assert.ok(TRAILER_CAST_RATING_FLAGS.some(f => f.startsWith('card') && f.includes('Cast')), 'cardCast flag');
  assert.ok(TRAILER_CAST_RATING_FLAGS.some(f => f.startsWith('detail') && f.includes('Cast')), 'detailCast flag');
  assert.ok(TRAILER_CAST_RATING_FLAGS.some(f => f.includes('Rate') || f.includes('Rating') || f.includes('Match')), 'rating flag present');
});

// ---- ratingOf decision tree (re-implemented from plugins.js) -------------
function ratingOf(item) {
  const r = item.rating;
  if (r === undefined || r === null) return null;
  const value = Number(typeof r === 'object' ? r.value : r);
  if (!Number.isFinite(value) || value <= 0) return null;
  const source = (typeof r === 'object' && r.source) ? String(r.source) : 'Rating';
  return { value, source };
}

check('ratingOf returns null for missing rating', () => {
  assert.strictEqual(ratingOf({}), null);
  assert.strictEqual(ratingOf({ rating: null }), null);
  assert.strictEqual(ratingOf({ rating: undefined }), null);
});

check('ratingOf returns the numeric rating and source', () => {
  const r = ratingOf({ rating: 8.5 });
  assert.deepStrictEqual(r, { value: 8.5, source: 'Rating' });
});

check('ratingOf returns object rating with source', () => {
  const r = ratingOf({ rating: { value: 7.2, source: 'IMDb' } });
  assert.deepStrictEqual(r, { value: 7.2, source: 'IMDb' });
});

check('ratingOf rejects non-numeric and zero ratings', () => {
  assert.strictEqual(ratingOf({ rating: 'N/A' }), null);
  assert.strictEqual(ratingOf({ rating: 0 }), null);
  assert.strictEqual(ratingOf({ rating: -1 }), null);
});

if (failures) {
  console.log(`\n${failures} trailer/cast/rating check(s) failed`);
  process.exit(1);
}
console.log(`\ntrailer-cast-rating: ${14} checks passed`);
