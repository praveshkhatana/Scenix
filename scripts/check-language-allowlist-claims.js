'use strict';
/*
 * The language rule must not drop a title because of a word nobody meant as a language.
 *
 * Three defects made the TV refuse to play a title the hub's own shelf had listed. All three are in this
 * gate because each one is invisible in the code that implements it:
 *
 *  1. `langCodes` accepted any three-character token as an ISO-639-3 code. The addons answer "n/a" when
 *     they do not know, and "n/a" is three characters — so a title whose real claim was one word became
 *     two, and the rule's "one uncorroborated word stays on the shelf" hatch stopped firing.
 *  2. The rule asked the copies what language they spoke by reading `s.language` / `s.languages`, but the
 *     copies carry their languages under `_langs`. So the evidence was invisible: a title with a Hindi
 *     copy in the folder was dropped for claiming German.
 *  3. `langdb` learned and re-served the placeholder as an answer. The first answer wins there and the
 *     file outlives the request, so one poisoned answer taught this hub a language for that title for
 *     good — 151 titles on a live hub carried a language nobody had ever named.
 *
 * The rule's own docstring is the contract: unknown is not wrong, a one-word claim with nothing behind
 * it stays on the shelf, and the copies are the evidence. This gate is the shelf and the play answer
 * agreeing, which is the thing a viewer actually notices.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// A data dir of our own, so this gate never reads (or writes) the settings, language file or addon cache
// of a hub that happens to be running on this machine.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-langclaims-'));
process.env.DATA_DIR = data;
process.env.SETTINGS_FILE = path.join(data, 'settings.json');
process.env.ADDONS_FILE = path.join(data, 'addons.json');
process.env.ADDON_CACHE_FILE = path.join(data, 'addon-cache.json');
process.env.LANGUAGES_FILE = path.join(data, 'languages.json');

const settings = require('../hub/core/settings');
const addons = require('../hub/core/addons');
const rule = require('../hub/rules/language_allowlist');
const langdb = require('../hub/core/langdb');

const CHECKS = [];
function check(name, fn) { CHECKS.push({ name, fn }); }

// The household this gate plays the part of: a hub whose owner watches Hindi and English.
const ALLOW = ['hin', 'eng'];
const ctx = { profile: { id: '1000', rules: {}, languages: null } };
settings.set({ languages: ALLOW });

/** The rule's answer for a title, as the hub would see it. */
async function verdict(item) {
  return (await rule.apply({ identity: 'imdb:test', ...item }, ctx)) ? 'KEPT' : 'DROPPED';
}

// ---- 1. a placeholder is not a language claim ------------------------------------------------------

check('"n/a" is not a language code', () => {
  assert.strictEqual(addons.util.langCodes('n/a'), null,
    'langCodes turned the placeholder "n/a" into a language');
  assert.strictEqual(addons.util.langCodes('N/A'), null, 'the placeholder must not survive upper-casing');
});

check('"n/a" mixed with a real claim leaves one word', () => {
  assert.deepStrictEqual(addons.util.langCodes('n/a,ger'), ['ger'],
    'a placeholder beside a real claim must leave the real claim alone');
});

check('other unknown-word tokens are not claims either', () => {
  for (const token of ['na', 'none', 'null', 'unknown', 'unk', '-', '--', 'und', 'mis', 'zxx', 'qaa']) {
    assert.strictEqual(addons.util.langCodes(token), null,
      `the placeholder "${token}" became a language claim`);
  }
});

check('real languages still parse, by code and by name', () => {
  assert.deepStrictEqual(addons.util.langCodes('hin'), ['hin'], 'a real code must survive');
  assert.deepStrictEqual(addons.util.langCodes('hindi'), ['hin'], 'a real name must still map');
  assert.deepStrictEqual(addons.util.langCodes('ger,eng'), ['ger', 'eng'], 'two real codes must survive');
  assert.deepStrictEqual(addons.util.langCodes('multi'), null,
    'a word that is not a language must not become one');
});

// ---- 2. the copies are the evidence, under the field name they actually carry -----------------------

check('the title that was dropped on the TV is kept now', async () => {
  // Exactly what the hub answered: the tile claims "n/a" and "ger", and nothing speaks for the copies.
  assert.strictEqual(await verdict({ languages: ['n/a', 'ger'], sources: [] }), 'KEPT',
    'the placeholder inflated the word count and the title was dropped');
});

check('a copy in an allowed language keeps the title', async () => {
  assert.strictEqual(await verdict({ languages: ['ger'], sources: [{ _langs: ['hin'] }] }), 'KEPT',
    'the rule could not see a Hindi copy because it read the wrong field name');
});

check('a copy in an allowed language keeps a multi-word title', async () => {
  assert.strictEqual(await verdict({ languages: ['ger', 'fre'], sources: [{ _langs: ['hin'] }] }), 'KEPT',
    'a Hindi copy in the folder must beat a two-word foreign claim');
});

check('the older field names are read too', async () => {
  assert.strictEqual(await verdict({ languages: ['ger', 'fre'], sources: [{ language: 'hin' }] }), 'KEPT',
    'a copy stating its language as `language` must also be evidence');
  assert.strictEqual(await verdict({ languages: ['ger', 'fre'], sources: [{ languages: ['hin'] }] }), 'KEPT',
    'a copy stating its language as `languages` must also be evidence');
});

// ---- 3. the rule still drops what it should ---------------------------------------------------------

check('a foreign title with no allowed copy is still dropped', async () => {
  assert.strictEqual(await verdict({ languages: ['ger', 'fre'], sources: [{ _langs: ['ger'] }, { _langs: ['fre'] }] }),
    'DROPPED', 'the rule must keep dropping a title nobody in this household can watch');
});

check('a title in an allowed language is kept', async () => {
  assert.strictEqual(await verdict({ languages: ['hin'], sources: [{ _langs: ['hin'] }] }), 'KEPT',
    'a Hindi title must stay');
});

check('an unknown title is kept', async () => {
  assert.strictEqual(await verdict({ languages: [], sources: [] }), 'KEPT', 'unknown is not wrong');
  assert.strictEqual(await verdict({ languages: ['n/a'], sources: [] }), 'KEPT', 'a placeholder is unknown');
});

check('the drop still says what it dropped and why', async () => {
  const item = { identity: 'imdb:test', languages: ['ger', 'fre'], sources: [{ _langs: ['ger'] }] };
  const kept = await rule.apply(item, ctx);
  assert.strictEqual(kept, null, 'a foreign title with no allowed copy must be dropped');
  assert.ok(item._langDroppedBecause, 'a dropped title must record why');
  assert.deepStrictEqual(item._langDroppedBecause.claimed, ['ger', 'fre'], 'the claim must be recorded');
  assert.deepStrictEqual(item._langDroppedBecause.allowed, ALLOW, 'the allow-list must be recorded');
});

check('the one-word claim is left uncorroborated, not dropped', async () => {
  const item = { identity: 'imdb:test', languages: ['ger'], sources: [] };
  const kept = await rule.apply(item, ctx);
  assert.ok(kept, 'a one-word claim with nothing behind it stays on the shelf');
  assert.strictEqual(kept._langUncorroborated, true, 'and it says so');
});

// ---- 4. the language file cannot teach a placeholder ------------------------------------------------

check('the language file refuses a placeholder answer', () => {
  langdb.learn('imdb:placeholder', ['n/a']);
  assert.deepStrictEqual(langdb.peek('imdb:placeholder'), [],
    'a placeholder was learned as an answer');
});

check('the language file learns a real answer', () => {
  langdb.learn('imdb:real', ['ger']);
  assert.deepStrictEqual(langdb.peek('imdb:real'), ['ger'], 'a real answer must be kept');
});

check('a poisoned file is repaired when it is read back', () => {
  // Write the file the way the old build did, then let a fresh reader have it.
  const file = path.join(data, 'languages.json');
  fs.writeFileSync(file, JSON.stringify({
    'imdb:poisoned': ['n/a'],
    'imdb:poisoned2': ['n/a', 'ger'],
    'imdb:healthy': ['hin'],
  }));
  const fresh = require('child_process').execFileSync(process.execPath, ['-e', `
    const db = require(${JSON.stringify(path.resolve(__dirname, '../hub/core/langdb.js'))});
    const out = {};
    for (const k of ['imdb:poisoned', 'imdb:poisoned2', 'imdb:healthy']) out[k] = db.peek(k);
    process.stdout.write(JSON.stringify(out));
  `], { env: { ...process.env, LANGUAGES_FILE: file }, encoding: 'utf8' });
  // The reader logs what it repaired, so the JSON is the last line rather than the whole output.
  const seen = JSON.parse(fresh.trim().split('\n').pop());
  assert.deepStrictEqual(seen['imdb:poisoned'], [], 'a stored placeholder must not come back as an answer');
  assert.deepStrictEqual(seen['imdb:poisoned2'], ['ger'],
    'a stored answer with a placeholder in it must keep only the real language');
  assert.deepStrictEqual(seen['imdb:healthy'], ['hin'], 'a healthy stored answer must survive');
});

(async () => {
  let failed = 0;
  for (const c of CHECKS) {
    try {
      await c.fn();
      console.log('  ok  ', c.name);
    } catch (e) {
      failed++;
      console.log('  FAIL', c.name, '\n        ', e.message);
    }
  }
  fs.rmSync(data, { recursive: true, force: true });
  if (failed) {
    console.log(`LANGUAGE CLAIM GATE FAILED: ${failed} of ${CHECKS.length}`);
    process.exit(1);
  }
  console.log(`LANGUAGE CLAIM GATE OK (${CHECKS.length}/${CHECKS.length})`);
})();
