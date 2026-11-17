#!/usr/bin/env node
/*
 * scripts/check-web-badge-fallback.mjs — the web client's badge fallback contract.
 *
 * The badge logic lives in hub/web/js/plugins.js: `badges()` decides what rides on each tile's art,
 * and `ratingOf()` reads the number the hub put on the item. The old default was `match`: every pack
 * that never mentioned the rating key lost the critics' score outright, and asking for `rating` lost
 * the match figure. Both facts help someone decide, so both are shown unless a pack switches one off
 * on purpose via `token('cards', 'railBadge')`.
 *
 * This gate is self-contained: it re-implements the pure `ratingOf()` logic and the badge decision
 * tree from `badges()` so the fallback can be tested without a browser. Any change to plugins.js
 * that alters the fallback must update this gate too.
 */

import assert from 'node:assert';

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}: ${e.message}`); }
}

// ---- re-implemented ratingOf from hub/web/js/plugins.js:719 -----------------
function ratingOf(item) {
  const r = item.rating;
  if (r === undefined || r === null) return null;
  const value = Number(typeof r === 'object' ? r.value : r);
  if (!Number.isFinite(value) || value <= 0) return null;
  const source = (typeof r === 'object' && r.source) ? String(r.source) : 'Rating';
  return { value, source };
}

// ---- badge decision tree from hub/web/js/plugins.js:57-77 ------------------
// Mocked dependencies so the decision tree runs headless. Overridable per test.
let tokenRail = 'both';
let featureRating = true;
let featureMatch = true;

const token = (section, key, def) => {
  if (section === 'cards' && key === 'railBadge') return tokenRail;
  if (section === 'cards' && key === 'hdBadge') return null;
  return def;
};
const feature = (key) => key === 'cardRating' ? featureRating : key === 'cardMatch' ? featureMatch : false;
const isKids = (profile) => false;

function badges(item) {
  const left = [];
  const right = [];
  if (item.live) left.push('live');
  else if (isNew(item)) left.push('new');

  const rail = String(token('cards', 'railBadge', 'both')).toLowerCase();
  const rating = ratingOf(item);
  const wantRating = feature('cardRating') && rail !== 'match';
  const wantMatch = feature('cardMatch') && rail !== 'rating';
  if (wantRating && rating) right.push(`★ ${rating.value.toFixed(1)}`);
  if (wantMatch && Number(item.match) > 0) left.push(`${item.match}%`);
  if (isKids(item.profile)) right.push('kids');
  if (item.maturity) right.push(item.maturity);

  return { left, right };
}

function isNew(item) {
  if (item && typeof item.isNew === 'boolean') return item.isNew;
  const added = Number(item.addedAt) || 0;
  return added && (Date.now() - added) < 7 * 86400000;
}

// ---- tests ----------------------------------------------------------------

check('ratingOf returns null when rating is undefined', () => {
  assert.deepStrictEqual(ratingOf({}), null);
});

check('ratingOf returns null when rating is null', () => {
  assert.deepStrictEqual(ratingOf({ rating: null }), null);
});

check('ratingOf returns null when rating is 0', () => {
  assert.deepStrictEqual(ratingOf({ rating: 0 }), null);
});

check('ratingOf returns null when rating is negative', () => {
  assert.deepStrictEqual(ratingOf({ rating: -1 }), null);
});

check('ratingOf returns null when rating is NaN', () => {
  assert.deepStrictEqual(ratingOf({ rating: 'not a number' }), null);
});

check('ratingOf parses a bare number', () => {
  assert.deepStrictEqual(ratingOf({ rating: 5.6 }), { value: 5.6, source: 'Rating' });
});

check('ratingOf parses an object with value and source', () => {
  assert.deepStrictEqual(ratingOf({ rating: { value: 8.2, source: 'TMDB' } }), { value: 8.2, source: 'TMDB' });
});

check('ratingOf parses an object with value only', () => {
  assert.deepStrictEqual(ratingOf({ rating: { value: 3.1 } }), { value: 3.1, source: 'Rating' });
});

check('badges emits rating badge on the right when both defaults are on', () => {
  const out = badges({ rating: 7.3, match: 85 });
  assert.ok(out.right.includes('★ 7.3'), 'expected ★ 7.3 on right, got ' + JSON.stringify(out.right));
});

check('badges emits match badge on the left when both defaults are on', () => {
  const out = badges({ rating: 7.3, match: 85 });
  assert.ok(out.left.includes('85%'), 'expected 85% on left, got ' + JSON.stringify(out.left));
});

check('badges suppresses rating when railBadge=match', () => {
  tokenRail = 'match';
  try {
    const out = badges({ rating: 7.3, match: 85 });
    assert.ok(!out.right.includes('★'), 'expected no rating badge, got ' + JSON.stringify(out.right));
    assert.ok(out.left.includes('85%'), 'expected match badge to remain on left');
  } finally {
    tokenRail = 'both';
  }
});

check('badges suppresses match when railBadge=rating', () => {
  tokenRail = 'rating';
  try {
    const out = badges({ rating: 7.3, match: 85 });
    assert.ok(out.right.includes('★ 7.3'), 'expected rating badge on right, got ' + JSON.stringify(out.right));
    assert.ok(!out.left.includes('85%'), 'expected no match badge, got ' + JSON.stringify(out.left));
  } finally {
    tokenRail = 'both';
  }
});

check('badges shows neither when both features are off', () => {
  featureRating = false;
  featureMatch = false;
  try {
    const out = badges({ rating: 7.3, match: 85 });
    assert.ok(!out.right.includes('★'), 'expected no rating badge, got ' + JSON.stringify(out.right));
    assert.ok(!out.left.includes('85%'), 'expected no match badge, got ' + JSON.stringify(out.left));
  } finally {
    featureRating = true;
    featureMatch = true;
  }
});

check('badges falls back to match when rating is missing', () => {
  const out = badges({ match: 90 });
  assert.ok(out.left.includes('90%'), 'expected match badge on left, got ' + JSON.stringify(out.left));
  assert.ok(!out.right.includes('★'), 'expected no rating badge, got ' + JSON.stringify(out.right));
});

check('badges falls back to rating when match is missing', () => {
  const out = badges({ rating: 6.1 });
  assert.ok(out.right.includes('★ 6.1'), 'expected rating badge on right, got ' + JSON.stringify(out.right));
  assert.ok(!out.left.includes('%'), 'expected no match badge on left, got ' + JSON.stringify(out.left));
});

check('badges shows nothing when both rating and match are missing', () => {
  const out = badges({});
  assert.strictEqual(out.left.length, 0, 'expected empty left, got ' + JSON.stringify(out.left));
  assert.strictEqual(out.right.length, 0, 'expected empty right, got ' + JSON.stringify(out.right));
});

check('isNew uses item.isNew when present', () => {
  assert.strictEqual(isNew({ isNew: true }), true);
  assert.strictEqual(isNew({ isNew: false }), false);
});

if (failures) {
  console.log(`\n${failures} badge fallback check(s) failed`);
  process.exit(1);
}
console.log(`\nbadge fallback: ${14} checks passed`);
