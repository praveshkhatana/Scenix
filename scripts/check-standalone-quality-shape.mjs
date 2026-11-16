#!/usr/bin/env node
/*
 * Standalone ↔ hub answer SHAPE parity (not emission parity).
 *
 * `scripts/check-standalone-quality-parity.mjs` (playback-map) asks whether a real Play answer leaving a
 * television contains these keys — a question about call sites. This gate asks the other question: do the two
 * backends agree about the *vocabulary* of the answer, key by key, in both directions? It reads no JVM, boots
 * no hub, and cannot be skipped by a missing Android checkout, which is the disagreement direction that matters:
 * a key missing on the standalone side fails HERE and merely skips THEIR gradle half
 * (app/src/test/java/com/scenix/tv/core/QualityParityTest.kt).
 *
 * Why both directions are asserted: tonight's audit found the two sides using one shared word for different
 * things — `quality` as a scraped playlist label in [core/LocalHub.kt](../app/src/main/java/com/scenix/tv/core/LocalHub.kt)
 * versus `quality{}` as a structured decision object from [hub/index.js](../hub/index.js#L2934). A one-sided
 * rename or a silently dropped key looks green to every gate that only checks its own side.
 *
 * Deliberate differences are listed once, with the reason, next to the check that enforces them; adding a key
 * to either list without a reason is what this file exists to make expensive.
 */
import fs from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HUB = path.join(ROOT, 'hub', 'index.js');
const QUALITY_CORE = path.join(ROOT, 'hub', 'core', 'quality.js');
const KF = path.join(ROOT, 'app', 'src', 'main', 'java', 'com', 'scenix', 'tv', 'core', 'QualityFacts.kt');
const LH = path.join(ROOT, 'app', 'src', 'main', 'java', 'com', 'scenix', 'tv', 'core', 'LocalHub.kt');

let passed = 0;
const failures = [];
const ok = (m) => { passed++; console.log('  ok  ' + m); };
const bad = (contract, detail) => { failures.push(`FAIL ${contract} — ${detail}`); };

function read(file) {
  if (!fs.existsSync(file)) throw new Error('missing source file: ' + path.relative(ROOT, file));
  return fs.readFileSync(file, 'utf8');
}

// Collect capture group 1 from every match. Written as a loop because three separate bugs in this file's first
// draft came from hand-balancing `[...new Set([...m.matchAll(re)].map(...)))]`.
function keys(iter) {
  const seen = new Set();
  for (const m of iter) seen.add(m[1]);
  return [...seen];
}

// Brace-matched body of a function/method whose declaration text is given. Returns '' when not found so a
// renamed constructor fails the shape checks loudly instead of crashing the gate.
// Return the balanced text starting at the first '{' at or after `from`.
function braceSlice(src, from) {
  const i = src.indexOf('{', from);
  if (i < 0) return '';
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (depth === 0) return src.slice(i, j + 1); }
  }
  return '';
}

// Drop whole-line comments from an extracted window. A record body with an explanation inside it reads as a
// shrunken record to a key scraper — measured when task-22 parked prose between `linkedMapOf(` and its first key
// and three of this gate's checks went red over nothing being removed. The author moved the prose out; this makes
// the scraper indifferent to where the next author puts it. Trailing comments after a key are left alone because
// they cannot hide a key.
function stripComments(text) {
  return text.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
}

// A slice of one declaration, bounded by the NEXT declaration rather than by a character count. A fixed window is
// a formatting bet: task-22 added six lines of KDoc above `rowFacts` and a 900-char window would have started
// reading mid-comment. Same lesson their emission gate learned the other way round — a fixed character budget or a
// whole-file negation both fail on layout, so boundaries are taken from the next declaration instead.
function namedWindow(src, declRegex) {
  const m = src.match(declRegex);
  if (!m) return '';
  // The terminator has to be a *sibling*, which means same indentation or shallower: measured, an indent-blind
  // pattern cut `qualityBody` at its first statement (`val out = LinkedHashMap…`, eight spaces in) and handed back
  // the signature, which reads like a deleted record rather than a slicing bug.
  const lineStart = src.lastIndexOf('\n', m.index) + 1;
  const indent = (/^[ \t]*/.exec(src.slice(lineStart)) || [''])[0].length;
  // Scan for a sibling starting on the line AFTER ours — otherwise the pattern matches the very line it is looking
  // for. But the returned window still starts at the match: an expression body (`fun rowFacts(f: Facts) =
  // linkedMapOf<String, Any?>(`) puts the record's opening token on the declaration line itself, and a window that
  // begins below it compares nothing. Measured: skipping the header in the returned slice as well turned this gate
  // red with its own guard, `rowFacts no longer builds a linkedMapOf of named keys`, over code nobody touched.
  const from = src.indexOf('\n', m.index) + 1;
  const rest = src.slice(from);
  const term = new RegExp(`\n[ \t]{0,${indent}}(?:private |internal )?(?:fun|val|var|const|class|object|/\\*\\*)`);
  const hit = rest.search(term);
  const end = hit < 0 ? 4000 : from - m.index + hit;
  return src.slice(m.index, m.index + end);
}

// A bounded slice after a declaration, for expression-body Kotlin functions that have no block to match.
function windowAfter(src, declRegex, span) {
  const m = src.match(declRegex);
  return m ? src.slice(m.index, m.index + span) : '';
}

function bodyOf(src, declRegex) {
  const m = src.match(declRegex);
  if (!m) return '';
  let i = src.indexOf('{', m.index);
  if (i < 0) return '';
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (depth === 0) return src.slice(i, j + 1); }
  }
  return '';
}

const hubSrc = read(HUB);
const coreSrc = read(QUALITY_CORE);
const kfSrc = read(KF);
const lhSrc = read(LH);

// ---------------------------------------------------------------- the quality{} block itself

// Keys the hub returns from qualityBody ([hub/index.js:2934](../hub/index.js#L2934)); indentation-anchored so a
// nested literal's keys are not mistaken for the answer's own.
const hubQualityKeys = keys(stripComments(bodyOf(hubSrc, /function qualityBody\(/)).matchAll(/^ {4}([a-zA-Z]\w*):/gm));
ok(`hub qualityBody enumerates ${hubQualityKeys.length} keys: ${hubQualityKeys.join(', ')}`);
if (hubQualityKeys.length < 6) bad('the hub side of the comparison has to keep finding its own keys', 'hub qualityBody parsed to too few keys — the builder was renamed or reindented');

// Keys standalone puts into the same object ([core/QualityFacts.kt](../app/src/main/java/com/scenix/tv/core/QualityFacts.kt)).
const saQualityKeys = keys(stripComments(bodyOf(kfSrc, /fun qualityBody\(/)).matchAll(/out\["(\w+)"\]/g));
ok(`standalone qualityBody enumerates ${saQualityKeys.length} keys: ${saQualityKeys.join(', ')}`);
if (saQualityKeys.length < 6) bad('the standalone side keeps answering a quality block', 'QualityFacts.qualityBody parses to too few keys — renamed or replaced');

// Differences allowed in one direction each, with the reason the code gives.
const HUB_ONLY_ALLOWED = { mixedFrom: 'a television carries media3 only — no ffmpeg, no muxer — so it must not invent a pairing' };
const STANDALONE_ONLY_ALLOWED = {
  currentName: 'band label rendered without hub facts',
  copies: 'how many copies this title has, counted locally',
};

const missingOnStandalone = hubQualityKeys.filter((k) => !saQualityKeys.includes(k) && !(k in HUB_ONLY_ALLOWED));
if (!missingOnStandalone.length) ok(`every hub quality key is answered by standalone (${hubQualityKeys.filter((k) => saQualityKeys.includes(k)).join(', ')})`);
else bad('standalone answers every structured key the hub puts in quality{}',
  `absent on the standalone side and unexplained: ${missingOnStandalone.join(', ')} — either emit it (null is fine, absence is not) or add it to HUB_ONLY_ALLOWED with the reason`);

const inventedByStandalone = saQualityKeys.filter((k) => !hubQualityKeys.includes(k) && !(k in STANDALONE_ONLY_ALLOWED));
if (!inventedByStandalone.length) ok('standalone invents no quality key the hub has never named');
else bad('the hub names every key standalone answers', `one-sided keys: ${inventedByStandalone.join(', ')} — a reader written against the hub will never see these`);

// The allowed asymmetry must stay allowed for the stated reason, not by accident.
if (saQualityKeys.includes('mixedFrom')) bad('standalone does not claim a pairing it cannot perform',
  'qualityBody now emits mixedFrom; on a box with no muxer that is the exact bug 52c875a fixed hub-side');
else if (!('mixedFrom' in HUB_ONLY_ALLOWED)) bad('the pairing asymmetry is documented', 'mixedFrom is absent on both sides but no longer listed as an allowed hub-only key');
else ok('the one deliberate asymmetry is the right one: mixedFrom stays hub-only because a television has no muxer');

// ---------------------------------------------------------------- offered[] rows

// The hub builds an offered row once, in core/quality.js; read its keys rather than trusting a comment.
const tiersBody = bodyOf(coreSrc, /function tiersOffered\(/);
const tierLit = (tiersBody.match(/\{[^{}]*\}/) || [''])[0];
const hubTierKeys = Array.from(new Set(keys(tierLit.matchAll(/(?:\{|,)\s*([a-zA-Z]\w*)\s*(?::|,|\s*\})/g))
  .concat(/\{\s*(band)\b/.test(tierLit) ? ['band'] : [])));
ok(`hub offered[] rows carry ${hubTierKeys.length} keys: ${hubTierKeys.sort().join(', ')}`);

const saTierKeys = keys(bodyOf(kfSrc, /fun qualityBody\(/).matchAll(/"([a-zA-Z]\w*)"\s+to/g));
ok(`standalone offered[] rows carry ${saTierKeys.length} keys: ${saTierKeys.sort().join(', ')}`);

if (hubTierKeys.length < 3 || saTierKeys.length < 3) bad('the tier-row comparison is actually comparing',
  `hub parsed ${hubTierKeys.length} keys, standalone ${saTierKeys.length} — one side's literal changed shape`);
else {
  const tierDiff = hubTierKeys.filter((k) => !saTierKeys.includes(k));
  if (!tierDiff.length) ok('every tier field the hub offers exists on a standalone tier row');
  else bad('offered[] rows speak one tier vocabulary', `hub-only fields: ${tierDiff.join(', ')} — either mirror them or drop them hub-side`);
}

// ---------------------------------------------------------------- the facts record behind both surfaces

// hub/core/quality.js returns one facts object; core/QualityFacts.kt mirrors it for a TV with no hub to read.
// One facts record, built by describe() in core/quality.js and returned as a literal; read the literal.
const describeBody = bodyOf(coreSrc, /function describe\(/);
const retAt = describeBody.indexOf('return {');
const factsLit = retAt < 0 ? '' : braceSlice(describeBody, retAt + 'return'.length);
const hubFactKeys = keys(factsLit.matchAll(/(?:^\s*|\{\s*)([a-zA-Z]\w*)\s*(?::|,)/gm));
if (hubFactKeys.length >= 6) ok(`hub facts record enumerates ${hubFactKeys.length} keys: ${hubFactKeys.sort().join(', ')}`);
else bad('the hub facts record is readable by this gate', `parsed only ${hubFactKeys.length} keys from core/quality.js — the builder was renamed or reindented`);

// Kotlin expression-body function: `fun rowFacts(f: Facts): Map<String, Any?> = linkedMapOf(...)`, so there is no
// brace to match — take the window after the declaration and prove it is still the function we think it is.
const rowFactsWindow = stripComments(namedWindow(kfSrc, /fun rowFacts\(/));
if (!/"band" to f\.band/.test(rowFactsWindow)) bad('the facts mirror window is still the facts mirror',
  'namedWindow cut somewhere other than at the record — this gate would compare a fragment and call it parity');
if (!/linkedMapOf<String, Any\?>\(/.test(rowFactsWindow)) bad('the standalone facts mirror is still a key-named map',
  'QualityFacts.rowFacts no longer builds a linkedMapOf of named keys — this gate would compare nothing');
const saFactKeys = keys(rowFactsWindow.matchAll(/"(\w+)"\s+to/g));
if (saFactKeys.length >= 6) ok(`standalone rowFacts mirrors ${saFactKeys.length} keys: ${saFactKeys.sort().join(', ')}`);
else bad('the standalone facts mirror is readable by this gate', `parsed only ${saFactKeys.length} keys from QualityFacts.rowFacts`);

// No facts gap right now. The one this allowlist existed for — `bandRank`, reported by this gate and not fixed
// by its author's round — is closed at the parity landing: `QualityFacts.rowFacts` mirrors it, serialised as an
// Int whenever the rank is whole, because Kotlin models ranks as Doubles (1440p sits at 4.5) while JavaScript
// writes 1080p's rank as `4`, and a television answering `4.0` would be byte-incomparable with the hub for no
// reason a reader can see. Empty rather than deleted on purpose: the day a new gap appears this fails loudly,
// and the cure is a stated reason here, not a quieter check.
const ALLOWED_FACT_GAPS = {};
const factGaps = hubFactKeys.filter((k) => !saFactKeys.includes(k));
const unlistedGaps = factGaps.filter((k) => !(k in ALLOWED_FACT_GAPS));
if (!unlistedGaps.length) ok(factGaps.length
  ? `facts gaps stay inside the stated ones (${Object.keys(ALLOWED_FACT_GAPS).join(', ')}) — still worth closing, not a silence`
  : 'the two facts records name the same fields: no gap allowed here, none found');
else bad('every hub facts field is mirrored on the TV or listed as a known gap with a reason',
  `newly missing and unexplained: ${unlistedGaps.join(', ')}`);

const inventedFacts = saFactKeys.filter((k) => !hubFactKeys.includes(k));
if (!inventedFacts.length) ok('standalone invents no facts key the hub never names');
else if (inventedFacts.every((k) => ['peers'].includes(k))) ok(`the only standalone-side extra is ${inventedFacts.join(', ')} — a real field on both backends, sourced differently (peersOf(s) hub-side)`);
else bad('the facts mirror adds nothing the hub does not also state', `one-sided keys: ${inventedFacts.join(', ')}`);

// Numbers have to agree too, not only names. Kotlin models ranks as Doubles (1440p sits at 4.5 between 1080p and
// 4K) while JavaScript has one number type and writes 1080p's rank as `4`; mirroring that field naively would put
// `4.0` on a television's wire beside the hub's `4` — same value, different bytes, and any reader comparing text
// sees a divergence that is not a bug. The coercion lives in rowFacts, so pin that it is still there.
const rankLines = rowFactsWindow.match(/"bandRank"[^\n]*/g) || [];
if (!rankLines.length) bad('a TV row still states the level rank', 'rowFacts no longer emits bandRank — the gap this gate reported has come back');
else if (/toInt\(\)/.test(rankLines[0])) ok('ranks are serialised so both backends print the same bytes (whole rank -> Int, a half-step keeps its decimal)');
else bad('bandRank is coerced before it is written', `rowFacts writes ${rankLines[0].trim()} — a Double prints 4.0 where the hub prints 4, and key-name parity hides that`);

// Row-level merge: an alternatives[] row is the explicit puts plus rowFacts, nulls made literal.
const altBodyKt = stripComments(bodyOf(lhSrc, /private fun alternativesJson\(/));
const saAltPuts = keys(altBodyKt.matchAll(/\.put\("(\w+)"/g));
const saAltKeys = Array.from(new Set(saAltPuts.concat(saFactKeys)));
ok(`standalone alternatives[] rows answer ${saAltKeys.length} keys once rowFacts is merged in (${saAltKeys.sort().join(', ')})`);
if (!/rowFacts\(factsOf\(src\)\)/.test(altBodyKt)) bad('an alternatives row still carries the facts record',
  'alternativesJson no longer merges QualityFacts.rowFacts — per-copy band/grade/peers left the sheet');
const hubRowStructured = ['band', 'grade', 'resolution', 'peers'];
const altMissing = hubRowStructured.filter((k) => !saAltKeys.includes(k));
if (!altMissing.length) ok('a standalone row carries the per-copy fields the sheet renders (null where the source states none)');
else bad('alternatives[] rows carry band/grade/resolution/peers on both backends', `missing standalone-side: ${altMissing.join(', ')}`);

// The scraped playlist label keeps an honest name without breaking the reader that predates the rename.
// One deliberate asymmetry, stated with its reason. The alias beside `playlistQuality` was kept while a reader
// still needed it; audio-pref retired that reader at `c9a0855` (row prose now reads playlistQuality -> label ->
// provider, proven on device by a pair of rows: one carries the scraped name, its neighbour has none and still
// renders its old label), so a television row must NOT answer `quality` — that word means the decision object at
// the top of the very same answer, and an unread alias would keep the overload alive.
if (saAltKeys.includes('playlistQuality') && !saAltKeys.includes('quality')) ok('the scraped label answers as `playlistQuality` alone; no row-level `quality` competes with the decision object');
else bad('the shared word stays single-meaning on a TV row', `row keys now: ${saAltKeys.join(', ')} — expected playlistQuality and NOT quality`);

// ---------------------------------------------------------------- mix-refusal vocabulary

// The five ids live in exactly one Kotlin place; read them rather than re-typing them here.
const consts = Object.fromEntries([...kfSrc.matchAll(/const val (\w+) = "([\w-]+)"/g)].map((m) => [m[1], m[2]]));
const idList = (kfSrc.match(/MIX_BLOCKED_IDS\s*=\s*listOf\(([^)]*)\)/) || [])[1] || '';
const appIds = [...idList.matchAll(/\b(MIX_\w+)\b/g)].map((m) => consts[m[1]]).filter(Boolean);
if (appIds.length >= 4) ok(`app-side refusal vocabulary read from QualityFacts.MIX_BLOCKED_IDS (${appIds.length}): ${appIds.join(', ')}`);
else bad('the refusal ids are enumerable from one place', `parsed ${appIds.length} ids from MIX_BLOCKED_IDS — a renamed constant silently shrinks this check`);

// Every id the app will accept must be produced by *some* backend, or the reader holds a sentence nobody can say.
for (const id of appIds) {
  const producers = [];
  if (new RegExp(`['"\`]${id}['"\`]`).test(hubSrc)) producers.push('hub/index.js');
  if (lhSrc.includes(`MIX_STANDALONE`) && id === consts.MIX_STANDALONE) producers.push('core/LocalHub.kt');
  else if (new RegExp(`"${id}"`).test(lhSrc)) producers.push('core/LocalHub.kt');
  if (producers.length) ok(`refusal id "${id}" has a producer: ${producers.join(', ')}`);
  else bad(`refusal id "${id}" is validated but never emitted`, 'QualityFacts.require would accept it and no backend can produce it — a viewer string with no author');
}

// And every cause the hub can actually name must be known to the app reader.
const hubCauses = keys(hubSrc.matchAll(/'((?:no-mix-binary|handed-to-device-engine|claimed-not-proven|no-donor-for-that-language))'/g));
if (hubCauses.length >= 4) {
  const unknown = hubCauses.filter((c) => !appIds.includes(c));
  if (!unknown.length) ok(`all ${hubCauses.length} hub mix causes are in the app's list`);
  else bad('the app reader knows every cause the hub emits', `unrecognised: ${unknown.join(', ')} — refusalNote will render nothing for these`);
} else bad('the hub’s cause strings were found to compare', `only ${hubCauses.length} matched; the chain wording moved`);

// ---------------------------------------------------------------- verdict

for (const f of failures) console.log(f);
if (failures.length) {
  console.log(`\nstandalone quality shape parity: ${passed} passed, ${failures.length} FAILED`);
  process.exit(1);
}
console.log(`\nstandalone quality shape parity: all ${passed} checks passed (shape only — emission is check-standalone-quality-parity.mjs)`);
