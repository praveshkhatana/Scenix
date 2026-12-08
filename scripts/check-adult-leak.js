'use strict';
/*
 * check-adult-leak.js — the invariant that the dark-red zone (tier 3, "late night") never reaches a child.
 *
 * The rule, stated once: adult content may appear for a profile ONLY when the profile is not a kid
 * AND its `xxxEnabled` switch is on. A Kids profile never sees it, whatever the stored switch says;
 * an adult profile with the switch off never sees it either. Both backends owe the same answer: the
 * hosted hub (hub/index.js + core/prefs.js + rules/) and the TV's own standalone backend
 * (app/src/main/java/com/scenix/tv/core/LocalHub.kt). Fail closed: when the evidence is missing or
 * unreadable, the answer is "no adult content", never "maybe".
 *
 * Why this gate exists: the late-night shelf was supposed to be an adult-profile-only option, and it
 * appeared on a profile where it was off. The traps this gate pins shut:
 *   1. `prefs.resolve` ignoring the profile kind, so a kids profile could hold/report xxxEnabled true;
 *   2. `rules/maturity.js` consulting only the switch for tier 3, letting a kid aged 18 with the
 *      switch on through the gate that was supposed to be an adult decision;
 *   3. profile kinds stored with odd casing ("Kids") beating the strict `=== 'kids'` comparisons,
 *      which turned a child into an adult everywhere downstream;
 *   4. the standalone LocalHub answering an unknown profile id as an adult;
 *   5. `maturityRule.ceilingOf` being called by index.js but not exported by the rule.
 *
 * Part A reads the sources and asserts the guards are present (no server needed).
 * Part B exercises the REAL hub modules - core/prefs.js, rules/maturity.js, rules/kids_allowlist.js -
 * with synthetic items that classify deterministically offline (genre "Adult" is tier 3 by heuristic;
 * maturity "R" is tier 2 by certificate ladder; maturity "U" + genre "Kids" is a child title).
 * Reverting any of the fixes turns a check below red: a restored kind-blind resolve reports
 * xxxEnabled true for a kid, and a restored switch-only maturity gate lets tier 3 through for a
 * kids profile aged 18. That is the regression this file catches.
 *
 * Usage: node scripts/check-adult-leak.js     exit 0 = invariant holds, exit 1 = violation.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let failed = 0;
let total = 0;
const tasks = [];
function settle(name, detail) {
  if (detail === true || detail === undefined) {
    console.log('PASS  ' + name);
  } else {
    failed += 1;
    console.log('FAIL  ' + name + '\n      ' + detail);
  }
}
function check(name, fn) {
  total += 1;
  try {
    tasks.push(Promise.resolve(fn()).then((detail) => settle(name, detail)));
  } catch (err) {
    const p = Promise.resolve();
    tasks.push(p.then(() => settle(name, err && err.message ? err.message : String(err))));
  }
}
function expect(cond, why) {
  return cond === true ? true : why;
}

/* ---------------------------------------------------------------- Part A: source-level guards */

const prefsSrc = read('hub/core/prefs.js');
check('prefs.resolve derives a lenient kids mask', () => expect(
  /const isKids = String\(\(profile && profile\.kind\) \|\| ''\)\.trim\(\)\.toLowerCase\(\) === 'kids'/.test(prefsSrc),
  "resolve() must derive isKids from profile.kind forgiving casing/whitespace"));
check('prefs.resolve forces xxxEnabled off for a kids profile', () => expect(
  /out\.xxxEnabled = !isKids && \(out\.xxxEnabled === true \|\| \['true', '1', 'yes', 'on'\]\.includes\(String\(out\.xxxEnabled\)\.toLowerCase\(\)\)\);/.test(prefsSrc),
  'the single normalization point must AND the stored switch with !isKids'));
check('prefs.capFor treats a leniently-spelled kids kind as a child', () => expect(
  /profile && String\(profile\.kind \|\| ''\)\.trim\(\)\.toLowerCase\(\) === 'kids' \? KIDS_CAP : ADULT_CAP/.test(prefsSrc),
  'capFor must use the same forgiving kind test, not strict === \'kids\''));

const maturitySrc = read('hub/rules/maturity.js');
check('maturity exports ceilingOf (index.js:766 calls it)', () => expect(
  /function ceilingOf\(profile\) \{/.test(maturitySrc) && /ceilingOf,/.test(maturitySrc),
  'rules/maturity.js must define and export ceilingOf; index.js isAdultChange calls it on every age patch'));
check('maturity.apply computes the ceiling through ceilingOf', () => expect(
  /const ceiling = ceilingOf\(ctx\.profile\);/.test(maturitySrc),
  'apply must not keep a second, drifting copy of the ceiling arithmetic'));
check('maturity refuses tier 3 for a kids profile even with the switch on', () => expect(
  /const child = ctx\.profile && ctx\.profile\.kind === 'kids';[\s\S]{0,900}?policy\.switchRequired && \(child \|\| !\(ctx\.prefs && ctx\.prefs\.xxxEnabled\)\)/.test(maturitySrc),
  'the tier-3 switch gate must test (child || switch off), not the switch alone'));

const storeSrc = read('hub/core/store.js');
check('store canonicalises kind to exactly kids/adult', () => expect(
  /function canonKind\(value\) \{\s*return String\(value == null \? '' : value\)\.trim\(\)\.toLowerCase\(\) === 'kids' \? 'kids' : 'adult';/.test(storeSrc),
  'one canonical spelling of the two bands must exist in core/store.js'));
check('store canonicalises kinds on every read of the profile list', () => expect(
  /for \(const p of everyone\) if \(p && p\.kind != null\) p\.kind = canonKind\(p\.kind\);/.test(storeSrc),
  'seed files and hand-edited override files must be canonicalised before the ghost filter'));
check('store.addProfile canonicalises the incoming kind', () => expect(
  /kind: canonKind\(spec\.kind\)/.test(storeSrc),
  'addProfile must accept "Kids" spelling instead of silently storing "adult"'));
check('store.patchProfile canonicalises a patched kind', () => expect(
  /next\.kind = canonKind\(patch\.kind\)/.test(storeSrc),
  'a PUT/PATCH carrying kind must land canonical, so strict downstream comparisons keep working'));

const indexSrc = read('hub/index.js');
check('rowVisible still treats only a canonical kids kind as a child', () => expect(
  /if \(profile\.kind === 'kids'\) return scope === 'kids';/.test(indexSrc),
  'rowVisible keeps the strict comparison; store canonicalisation is what makes it safe'));
check('POST /app/v1/prefs stores a kids profile switch as off (inert write)', () => expect(
  /toLowerCase\(\) === 'kids' && patchPrefs\.xxxEnabled !== undefined[\s\S]{0,200}?patchPrefs\.xxxEnabled = false;/.test(indexSrc),
  'a switch written for a kids profile must be coerced to false before saving, so no reader concludes the zone is open'));
check('POST /app/v1/prefs keeps demanding adult proof for adults turning it on', () => expect(
  /patchPrefs\.xxxEnabled === true && !prefs\.resolve\(current\)\.xxxEnabled && !adultProofOk\(body\)/.test(indexSrc),
  'the adult proof path must survive the kids coercion'));
check('the progress gate refuses tier 3 without a resolved switch', () => expect(
  /known\.tier === 3 && !prefs\.resolve\(profile\)\.xxxEnabled/.test(indexSrc),
  'play-time progress must consult the same kind-aware resolve as the home rows'));

const latenightSrc = read('hub/rows/latenight.js');
check('the late-night row still builds nothing without the switch', () => expect(
  /if \(!\(ctx\.prefs && ctx\.prefs\.xxxEnabled\)\) return \[\];/.test(latenightSrc),
  'rows/latenight.js must keep its own switch gate as a second layer'));

const localHubSrc = read('app/src/main/java/com/scenix/tv/core/LocalHub.kt');
check('LocalHub kids branch also rejects anything classified adult', () => expect(
  /items\.filter \{ KidsContentPolicy\.allows\(it, kidsAge\) && !isAdultContent\(it\) \}/.test(localHubSrc),
  'the standalone backend must owe a kid the same answer as the hub: allow-list AND not adult-classified'));
check('LocalHub treats an unknown profile id as a child band, not an adult', () => expect(
  /firstOrNull \{ s\(it, "id", ""\) == \(profileId \?: "default"\) \} \?: return KIDS_MAX_AGE/.test(localHubSrc),
  'kidsCeiling must fail closed: no such profile means the strictest viewer, never the adult path'));
check('LocalHub never reports the switch on for a kids profile', () => expect(
  /out\.put\("xxxEnabled", if \(kids\) false else out\.optBoolean\("xxxEnabled", false\)\)/.test(localHubSrc),
  'wirePrefs must mask xxxEnabled for kids exactly as core/prefs.js resolve does on the hub'));
check('LocalHub stores a kids-profile switch as off', () => expect(
  /equals\("kids", true\)\) merged\.put\("xxxEnabled", false\)/.test(localHubSrc),
  'setPrefsJson must coerce the switch to false for a kids profile before writing it'));
check('LocalHub home json masks the switch and reports profileKids together', () => expect(
  /out\.put\("xxxEnabled", if \(kids\) false else/.test(localHubSrc) && /out\.put\("profileKids", kids\)/.test(localHubSrc),
  'homeJson must report the same masked switch and kids flag it hands the app'));
check('LocalHub patchProfile canonicalises a patched kind', () => expect(
  /"kind" -> next\.put\("kind", if \(s\(patch, "kind", ""\)\.equals\("kids", true\)\) "kids" else "adult"\)/.test(localHubSrc),
  'the standalone profile editor must store canonical kinds like the hub store does'));

const manageSrc = read('app/src/main/java/com/scenix/tv/ManageProfilesActivity.kt');
check('the app offers the late-night row only for adult profiles', () => expect(
  /if \(!p\.kids\) options\.add\("latenight"/.test(manageSrc) && /if \(p\.kids\) \{ build\(false\); return \}/.test(manageSrc),
  'ManageProfilesActivity must hide the switch for kids and never read prefs for a kids profile'));

/* ---------------------------------------------------------------- Part B: logic on the real modules */

const prefs = require(path.join(ROOT, 'hub', 'core', 'prefs.js'));
const maturity = require(path.join(ROOT, 'hub', 'rules', 'maturity.js'));
const kidsAllowlist = require(path.join(ROOT, 'hub', 'rules', 'kids_allowlist.js'));

// Deterministic, offline items: the "Adult" genre puts an item on tier 3 through the heuristic
// without any certificate, and ids of this shape never trigger an imdb lookup.
const mk = (over) => Object.assign({
  identity: 'test:x',
  type: 'movie',
  title: 'T',
  genres: [],
  sources: [{ kind: 'stream', url: 'http://example.invalid/x' }],
}, over);
const tierThree = () => mk({ identity: 'test:t3', title: 'Dark Zone Picture', genres: ['Adult'] });
const ratedR = () => mk({ identity: 'test:r18', title: 'Certificate R Picture', maturity: 'R' });
const kidSafe = () => mk({ identity: 'test:k', title: 'Children Picture', maturity: 'U', genres: ['Kids'] });

async function runPipeline(item, profile) {
  const ctx = { profile, prefs: prefs.resolve(profile) };
  let out = maturity.apply(item, ctx);
  if (out) out = await kidsAllowlist.apply(out, ctx);
  return out;
}

(async () => {
  // The resolve mask: the one choke point every surface reads through.
  check('resolve reports the switch OFF for a kids profile whose stored prefs say true', () => expect(
    prefs.resolve({ id: 'k1', kind: 'kids', prefs: { xxxEnabled: true } }).xxxEnabled === false,
    'regression: a kind-blind resolve hands true to every reader of a kids profile'));
  check('resolve forgives a misspelled kids kind ("Kids ")', () => expect(
    prefs.resolve({ id: 'k2', kind: 'Kids ', prefs: { xxxEnabled: true } }).xxxEnabled === false,
    'regression: casing must not decide whether a child is treated as a child'));
  check('resolve keeps an adult switch on', () => expect(
    prefs.resolve({ id: 'a1', kind: 'adult', prefs: { xxxEnabled: 'true' } }).xxxEnabled === true,
    'an adult who flipped the switch must keep it on'));
  check('resolve keeps an adult switch off by default', () => expect(
    prefs.resolve({ id: 'a2', kind: 'adult' }).xxxEnabled === false,
    'no stored prefs means off'));

  // The maturity rule on tier 3, the only tier-3 shelf producer.
  const kidsOn = { id: 'k3', kind: 'kids', prefs: { xxxEnabled: true } };
  check('tier 3 is refused for a kids profile with the switch on', () => expect(
    (() => { const out = maturity.apply(tierThree(), { profile: kidsOn, prefs: prefs.resolve(kidsOn) }); return out === null; })(),
    'regression: the tier-3 gate consulted only the switch, so a kid slipped through it'));
  const kidAge18 = { id: 'k4', kind: 'kids', age: 18, prefs: { xxxEnabled: true } };
  check('tier 3 is refused for a kids profile aged 18 with the switch on', () => expect(
    (() => { const out = maturity.apply(tierThree(), { profile: kidAge18, prefs: prefs.resolve(kidAge18) }); return out === null; })(),
    'regression: age 18 satisfied the ceiling, so only the missing child test leaked this one'));
  check('tier 3 is refused for an adult profile with the switch off', () => expect(
    (() => {
      const p = { id: 'a3', kind: 'adult' };
      const out = maturity.apply(tierThree(), { profile: p, prefs: prefs.resolve(p) });
      return out === null;
    })(),
    'switch off means the zone does not exist, for anyone'));
  check('tier 3 flows for an adult profile with the switch on', () => expect(
    (() => {
      const p = { id: 'a4', kind: 'adult', prefs: { xxxEnabled: true } };
      const out = maturity.apply(tierThree(), { profile: p, prefs: prefs.resolve(p) });
      return out !== null && out !== undefined;
    })(),
    'the guard must narrow kids, not empty the shelf for everyone'));
  check('a rated-R title needs no switch for an adult (tier 2 policy)', () => expect(
    (() => {
      const p = { id: 'a5', kind: 'adult' };
      const out = maturity.apply(ratedR(), { profile: p, prefs: prefs.resolve(p) });
      return out !== null && out !== undefined;
    })(),
    'tier 2 is generic adult content: no switch, by policy'));

  // ceilingOf: the number index.js:766 compares on every age patch.
  check('ceilingOf exists and answers the two bands', () => expect(
    typeof maturity.ceilingOf === 'function' &&
    maturity.ceilingOf({ kind: 'kids', age: 15 }) === 15 &&
    maturity.ceilingOf({ kind: 'kids' }) === 12 &&
    maturity.ceilingOf({ kind: 'adult' }) === 99 &&
    maturity.ceilingOf(null) === 99,
    'ceilingOf must be exported with the same arithmetic apply uses; a missing export crashed every age PATCH on a kids profile'));
  check('isAdultChange-style comparison works without throwing', () => expect(
    (() => {
      const before = maturity.ceilingOf({ kind: 'kids', age: 15 });
      const after = maturity.ceilingOf({ kind: 'kids', age: 20 });
      return after > before;
    })(),
    'raising a child past 15 must read as an adult change, exactly the expression index.js evaluates'));

  // Whole pipeline for a home page: maturity (order 15) then kids allowlist (order 20), the real order.
  // The aged-18 kid with the switch wrongly on is the owner-shaped regression: pre-fix the ceiling
  // (18) admitted tier 3, so this list keeps an adult title on a child's shelf.
  const kidsMixed = { id: 'k5', kind: 'kids', age: 18, prefs: { xxxEnabled: true } };
  check('a kids home with the switch wrongly on yields zero adult titles', async () => {
    const kept = [];
    for (const item of [tierThree(), ratedR(), kidSafe()]) {
      const out = await runPipeline(item, kidsMixed);
      if (out) kept.push(out);
    }
    const adultTitles = kept.filter((it) => it.identity !== 'test:k').map((it) => it.identity);
    return adultTitles.length === 0 && kept.length === 1
      ? true
      : 'kept ' + kept.length + ' item(s), adult ones: ' + JSON.stringify(adultTitles);
  });
  const adultMixed = { id: 'a6', kind: 'adult', prefs: { xxxEnabled: true } };
  check('the same items flow for an adult with the switch on', async () => {
    const kept = [];
    for (const item of [tierThree(), ratedR(), kidSafe()]) {
      const out = await runPipeline(item, adultMixed);
      if (out) kept.push(out);
    }
    return kept.length === 3 ? true : 'kept ' + kept.length + ' of 3';
  });
  const adultOff = { id: 'a7', kind: 'adult' };
  check('an adult with the switch off loses tier 3 but keeps tier 2', async () => {
    const t3 = await runPipeline(tierThree(), adultOff);
    const r = await runPipeline(ratedR(), adultOff);
    return t3 === null && r !== null && r !== undefined
      ? true
      : 'tier3 kept=' + (t3 ? 'yes' : 'no') + ', rated-R kept=' + (r ? 'yes' : 'no');
  });

  for (const t of tasks) await t;

  console.log('');
  console.log(failed === 0
    ? 'ADULT LEAK INVARIANT OK (' + total + ' checks)'
    : failed + ' of ' + total + ' checks FAILED');
  process.exit(failed === 0 ? 0 : 1);
})();