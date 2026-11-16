#!/usr/bin/env node
/*
 * check-standalone-quality-parity.mjs — one contract, two backends.
 *
 * The owner asked for every source to be there with proper peer counts and media resolution, for grades
 * (CAM, DVD, SDRip…) to be visible rather than hidden, and for a way to move ONE title off `auto` onto a
 * level of their choosing when a night feels like too much buffering. The hub answers all three: a
 * `quality{}` object on every Play answer and band/grade facts beside every copy (`hub/core/quality.js`).
 * A television playing by itself answered neither — it had no `quality{}` block at all, and its
 * `alternatives[]` rows carried a field called `quality` holding a scraped playlist label. One token, two
 * meanings, and the player reads the first one into an empty object on a standalone box.
 *
 * This gate holds the seam that fix creates. It does not re-test the parsing rules — those live in
 * `app/src/test/java/com/scenix/tv/core/QualityParityTest.kt` (gradle `testDebugUnitTest`) and
 * `hub/test/quality-tier-press.mjs` — it tests the things a JVM test cannot see: that the standalone answer
 * actually emits the keys, that it never invents a sound pairing it has no muxer to build, and that the two
 * vocabularies still name the same bands and grades. Where a claim depends on running Kotlin, this gate says
 * out loud that it abstained rather than reporting a pass it did not earn; that is the same discipline as a
 * missing ffprobe on the hub side, where a language claim comes back `confirmed: false` instead of silent.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const QualityFactsBandTest = (v) => typeof v === 'string' && /^\d{3,4}p$/.test(v);

let failures = 0;
let passed = 0;
const ok = (m) => { passed++; console.log('  ok  ' + m); };
const bad = (m) => { failures++; console.log('  FAIL  ' + m); };
const check = (cond, m) => (cond ? ok(m) : bad(m));

const facts = read('app/src/main/java/com/scenix/tv/core/QualityFacts.kt');
const hub = read('app/src/main/java/com/scenix/tv/core/LocalHub.kt');
const player = read('app/src/main/java/com/scenix/tv/PlayerActivity.kt');
const qualityJs = read('hub/core/quality.js');
const indexJs = read('hub/index.js');

// ---- 1. the two sides name the same bands -----------------------------------------------------------
//
// A fork here is a TV offering a level the hub refuses, or the reverse, with nothing failing anywhere.
const jsBands = [...qualityJs.matchAll(/\{\s*band:\s*'(\d+p)'/g)].map((m) => m[1]);
const ktBands = [...facts.matchAll(/Band\("(\d+p)"/g)].map((m) => m[1]);
check(jsBands.length >= 6 && ktBands.length >= 6, `band tables read on both sides (${jsBands.length} JS / ${ktBands.length} Kotlin)`);
check(JSON.stringify(jsBands) === JSON.stringify(ktBands),
  `the band ladder is identical: ${ktBands.join(' ')}`);

// ---- 2. and the same grades, word for word ----------------------------------------------------------
const jsGradeWords = new Set();
for (const m of qualityJs.matchAll(/grade:\s*'(\w+)',\s*name:[^,]+,\s*rank:\s*\d+,\s*words:\s*\[([^\]]+)\]/g)) {
  for (const w of m[2].split(',')) { const t = w.trim().replace(/^'|'$/g, ''); if (t) jsGradeWords.add(t); }
}
const ktGradeWords = new Set();
for (const m of facts.matchAll(/Grade\("(\w+)",\s*"\w+",\s*\d+,\s*listOf\(([^)]+)\)/g)) {
  for (const w of m[2].split(',')) { const t = w.trim().replace(/^"|"?$/g, ''); if (t) ktGradeWords.add(t); }
}
check(jsGradeWords.size > 20 && ktGradeWords.size > 20, `grade vocabularies read on both sides (${jsGradeWords.size} JS / ${ktGradeWords.size} Kotlin)`);
const missingInKt = [...jsGradeWords].filter((w) => !ktGradeWords.has(w));
const extraInKt = [...ktGradeWords].filter((w) => !jsGradeWords.has(w));
check(!missingInKt.length && !extraInKt.length,
  `every grade token matches${missingInKt.length ? ' — Kotlin missing: ' + missingInKt.join(', ') : ''}${extraInKt.length ? ' — Kotlin extra: ' + extraInKt.join(', ') : ''}`);

// ---- 3. the mix vocabulary is one list on each side, with one shared addition ------------------------
const ktIds = [...facts.matchAll(/const val MIX_\w+ = "([\w-]+)"/g)].map((m) => m[1]);
check(ktIds.length === 5 && ktIds.includes('standalone-no-mix'),
  `Kotlin registers five mix causes: ${ktIds.join(', ')}`);
for (const id of ['no-mix-binary', 'handed-to-device-engine', 'claimed-not-proven', 'no-donor-for-that-language']) {
  check(indexJs.includes(`'${id}'`), `the hub can still produce ${id} (so the shared list is not inventing one)`);
}
check(qualityJs.includes('mixBlocked') || indexJs.includes('mixBlocked'), '`mixBlocked` is a real wire key on the hub side');

// ---- 4. standalone answers the quality object, and never promises a pairing --------------------------
//
// This is the half a JVM unit test cannot see: whether the answer that leaves the TV contains the block.
const qPuts = (hub.match(/put\("quality", jsonOf\(QualityFacts\.qualityBody/g) || []).length;
check(qPuts >= 2, `a standalone Play answer carries quality{} on both paths (${qPuts}: played and refused)`);
check(!/put\("mixedFrom"/.test(hub), 'standalone emits no mixedFrom — it has no muxer to pair sound with');
check((hub.match(/mixBlocked = QualityFacts\.MIX_STANDALONE/g) || []).length >= 2,
  'both answers name why there is no mix instead of leaving the viewer to guess');
check(/require\(mixBlocked in MIX_BLOCKED_IDS\)/.test(facts),
  'an unregistered reason string cannot reach the wire');

// ---- 5. rows carry the row facts, with unknown kept unknown -----------------------------------------
check(/QualityFacts\.rowFacts\(factsOf\(src\)\)\.forEach \{ \(k, v\) -> put\(k, v \?: JSONObject\.NULL\) \}/.test(hub),
  'every alternative row carries band/grade/resolution/peers as explicit nulls, not dropped keys');
for (const key of ['band', 'bandRank', 'bandFrom', 'grade', 'gradeName', 'gradeRank', 'resolution', 'peers']) {
  check(new RegExp(`"${key}" to `).test(facts), `row fact ${key} is emitted by the shared builder`);
}
check(/peers = if \(peersRaw == null \|\| peersRaw < 0\) null else peersRaw/.test(facts),
  'an uncounted swarm stays null; a counted zero stays zero');
// The alias is gone rather than merely renamed alongside: on this backend a row must not answer `quality` at
// all, because that word means the decision object at the top of the same answer. Specific to `src.quality` —
// LocalHub puts a key called `quality` in other structures (add-on stream rows, live variants) where it has
// always meant the scraped label, and those are not this contract.
// Scoped to the alternatives body by name, not by a fixed-size window: LocalHub puts a key called `quality` in
// four other structures (add-on stream rows at :457, live variants at :812/:1795, the sources shelf at :2674, and
// the inverted toggle answer at :1858) where it has always meant something else again, and a whole-file regex
// would report this contract as broken for all of them.
// Window by *sibling declaration*, not by one keyword: bounding on the next literal `private fun` cuts short
// the moment a helper or a `val` moves between two builders, and a truncated record reads as a missing key —
// the exact failure mode qa-runner's fixed-size window hit from the other direction an hour earlier.
const altStart = hub.search(/\n\s*(?:private )?fun alternativesJson\(/);
// Skip the declaration's own line first — it matches the terminator pattern itself, which is how this window
// came back empty on its first run and reported a missing vocabulary that was really a slice of zero length.
const bodyStart = altStart >= 0 ? hub.indexOf('\n', altStart + 1) + 1 : -1;
const rest = bodyStart >= 0 ? hub.slice(bodyStart) : '';
const nextDecl = rest.search(/^\s{4}(?:private |internal )?(?:fun|val|var|const|object|class)\b|^\s{4}\/\*\*/m);
const altEnd = nextDecl >= 0 ? bodyStart + nextDecl : -1;
const altBody = (altStart >= 0 && altEnd > altStart) ? hub.slice(altStart, altEnd) : '';
if (!altBody.includes('playlistQuality')) bad('the alternatives builder was found and is whole',
  `window covers ${altBody.length} chars from index ${altStart} — if this is red after a refactor, the window ended early, not the vocabulary`);
check(/"playlistQuality", src\.quality/.test(altBody), 'an alternatives row names the scraped label for what it is');
check(!/put\("quality", src\.quality\)/.test(altBody),
  'and answers no row-level `quality` to compete with the decision object at the top of the same answer');

// ---- 6. an explicit tier is honoured absolutely ------------------------------------------------------
check(/QualityFacts\.seatForTier\(fresh\.map \{ factsOf\(it\) \}, pinTier\)/.test(hub),
  'a pinned tier filters the seats instead of re-scoring them');
check(/keep\.kept\.isEmpty\(\)[\s\S]{0,1200}?unavailable = pinUnavailable/.test(hub) &&
  /current = null,/.test(hub),
  'a pinned level nothing here carries answers current:null + unavailable:<band>, and takes no seat anyway');
check(/alternativesJson\(sources, null\)/.test(hub),
  'the refusal keeps every other copy listed — refusing a level is not hiding the shelf');
check(/mixBlocked=\$\{QualityFacts\.MIX_STANDALONE\}/.test(hub),
  'the refusal names its cause on both channels - the JSON answer and the log line beside it');
check(/storedPin\(profileId, address\)/.test(hub) && /rememberPin\(profileId, address, askedTier\)/.test(hub),
  'the pin is per profile and per show: pressed once, honoured for the series, cleared by auto');
check(/fun titleKey/.test(facts) && /titleKey/.test(qualityJs),
  'both sides key a pin on the show, not on one file inside it');

// ---- 7. the reader really does read this shape -------------------------------------------------------
check(/optJSONObject\("quality"\)/.test(player),
  'the player still reads reply.quality — standalone now answers something into it');

// ---- 8. a fixture speaking for a television must speak a television's vocabulary -------------------------
//
// Device fixtures are inputs to proofs, so they drift the way test doubles always drift: someone adds the key
// the hub sends because it "looks incomplete", and a scenario then renders a shape no backend can produce. The
// two drifts here were real and are named in audio-pref's own words back to me: an explicit `mixedFrom: null`
// on a standalone arm (which reads as "looked for a pairing, found none" — the hub's meaning — where a TV has
// nothing that could look) and `unavailable: false`, a third state beside band-name and null.
const fixtureDirs = fs.readdirSync(path.join(ROOT, 'app', 'src', 'main', 'assets'))
  .filter((d) => d.startsWith('fixtures-'));
let arms = 0;
for (const dir of fixtureDirs) {
  const file = path.join(ROOT, 'app', 'src', 'main', 'assets', dir, 'home.json');
  if (!fs.existsSync(file)) continue;
  let j; try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
  for (const [name, val] of Object.entries(j.play || {})) {
    const ans = Array.isArray(val) ? val[0] : val;
    const q = ans && ans.quality;
    if (!q || q.mixBlocked !== 'standalone-no-mix') continue;
    arms++;
    check(!('mixedFrom' in q), `${dir}/${name}: a standalone arm answers no mixedFrom at all (null would claim a search this backend cannot run)`);
    check(q.unavailable === null || QualityFactsBandTest(q.unavailable),
      `${dir}/${name}: unavailable is a band name or null, never a boolean (three states for one field read as two)`);
  }
}
check(arms >= 1, `fixture arms that speak as a television were found and checked (${arms}) — zero means this section compared nothing`);

// ---- 9. run the Kotlin decisions when a JVM is reachable, and say so when it is not -------------------
// A JVM alone is not enough: `testDebugUnitTest` needs the Android SDK too, and a machine with one and not
// the other fails the build for a reason that has nothing to do with the contract. All three must be present
// before this gate is allowed to claim it ran the Kotlin decisions.
const jdk = process.env.JAVA_HOME || '/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home';
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
    path.join(process.env.HOME || '', 'Library', 'Android', 'sdk');
const wrapper = path.join(ROOT, 'app', 'gradlew');
// Inside `test-all` the JVM half is skipped rather than run: the runner caps a quick-tier gate at about a
// minute, and a cold gradle daemon competing with other agents' builds can spend all of it. The Kotlin
// decisions are not left unguarded — CI's android job runs `gradlew test` over this very test class — so the
// honest statement here is which half ran where, not a claim that the suite proved it. Run this file on its
// own (or set SCENIX_JVM=1 under the runner) and it executes them in front of you.
const wantJvm = process.env.SCENIX_JVM === '1' || !process.env.TEST_ALL;
if (wantJvm && fs.existsSync(wrapper) && fs.existsSync(jdk) && fs.existsSync(sdk)) {
  const r = spawnSync('./gradlew', ['testDebugUnitTest', '--tests', '*QualityParityTest*', '--offline', '-q'], {
    cwd: path.join(ROOT, 'app'),
    env: { ...process.env, JAVA_HOME: jdk, ANDROID_HOME: sdk },
    encoding: 'utf8',
    timeout: 900_000,
  });
  if (r.status === 0) ok('gradle testDebugUnitTest: QualityParityTest green (band/grade parsing, pin refusal, no invented pairing)');
  else bad(`gradle testDebugUnitTest failed: ${(r.stderr || r.stdout || '').split('\n').slice(-6).join('\n         ')}`);
} else {
  const why = wantJvm
    ? 'no JDK/SDK/gradlew on this machine'
    : 'inside test-all, where the runner caps a quick gate at about a minute and a cold gradle under parallel load spends all of it';
  console.log(`  abstain  ${why}: the Kotlin decisions (bandOf/gradeOf tables, pinned-tier seat filtering, ` +
    'peers-unknown-is-null) were NOT executed here. The assertions above are static and structural only; ' +
    "CI's android job runs the same class via `gradlew test`.");
}

console.log(failures ? `\n${failures} standalone-parity check(s) failed` : `\nstandalone quality parity: all ${passed} checks passed`);
process.exit(failures ? 1 : 0);
