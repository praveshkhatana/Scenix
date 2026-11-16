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

// One window builder for every source-scraping check in this file, because both directions of the same bug bit
// tonight: a fixed character budget reads a shrunken vocabulary when comments move (qa-runner, `47616cd`), and a
// terminator pattern that matches the declaration being sought returns an empty window that reads as a deleted
// key (mine, `c8b8eef`, then again here when `\s*` swallowed the blank line above three builders and the scan
// restarted on the header itself). So: find the signature, start the window after the declaration's own line, and
// stop at a sibling declaration at the signature's indent or shallower. Callers guard on presence themselves —
// an empty window must fail as a contract failure, never as a missing key.
const namedWindow = (src, name) => {
  const sig = src.search(new RegExp(`\\bfun ${name}\\(`));
  if (sig < 0) return '';
  const lineEnd = src.indexOf('\n', sig);
  if (lineEnd < 0) return '';
  // Indent of the declaration's own LINE, not of the matched name: the regex finds `fun`, which sits after
  // `private `, so anchoring on the match would find no leading whitespace, infer a top-level function, and let
  // the window run to end of file — which is how this version passed three checks by comparing everything.
  const lineStart = src.lastIndexOf('\n', sig) + 1;
  const indent = (src.slice(lineStart).match(/^([ \t]*)/) || [, ''])[1].length;
  const rest = src.slice(lineEnd + 1);
  const term = new RegExp(
    `^[ \\t]{0,${indent}}(?:private |internal |suspend )?(?:fun|val|var|const|object|class)\\b` +
    `|^[ \\t]{0,${indent}}/\\*\\*`, 'm');
  const stop = rest.search(term);
  return stop >= 0 ? rest.slice(0, stop) : rest;
};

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
const altStart = hub.indexOf('fun alternativesJson(');
const altWindow = namedWindow(hub, 'alternativesJson');
const altBody = altWindow;
if (!altBody.includes('playlistQuality')) bad('the alternatives builder was found and is whole',
  `window covers ${altBody.length} chars from signature at ${altStart} — if this is red after a refactor, the window ended early, not the vocabulary`);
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

// ---- 7b. the asymmetry is deliberate, and stated where it is enforced -------------------------------
//
// `quality` still means "the scraped playlist label" on four other surfaces of the same answer, and audio-pref
// ruled that stays as it is (`67a534d`, answered when asked twice). Their reasoning, kept here because it is the
// kind of judgement that decays into an oversight: the only reader left on those arrays is band-shaped and
// self-limiting — PlayerActivity.kt:6436 pipes the value through qualityWord() and then requires ^\d{3,4}p$, so a
// scraped label sitting in that key is ignored rather than misread; and those surfaces have phone/pairing and web
// consumers whose readers neither of us enumerated, so renaming a wire key there for tidiness spends blast radius
// better kept for the keys that actually broke a viewer's trust — `band` versus `playlistQuality` on rows people
// press. Renaming any of them is still allowed, just not silently: move the readers in the same commit and update
// this list with it.
const SCRAPED_LABEL_SURFACES = ['sourceJson', 'itemJson', 'variantJson'];
for (const fn of SCRAPED_LABEL_SURFACES) {
  const body = namedWindow(hub, fn);
  check(body.length > 40 && body.includes('put("quality"'),
    `${fn} still answers row-level \u0060quality\u0060 as the scraped label — a deliberate asymmetry, see the note above` +
      (body.length > 40 ? '' : ` (window was only ${body.length} chars: the scan failed, the vocabulary did not)`));
}
check(!altBody.includes('put("quality"'),
  'and the asymmetry holds in the other direction: the rows a viewer presses carry no competing `quality`');

// The Kotlin/JS comparison above reads *literals* out of both sources, which is exactly its limit: it proves the
// built-in vocabularies agree, not that a viewer can only ever see those words. If a grade word or band ever
// arrives dynamically — add-on metadata folded into the table, a config override, a runtime `push` — the equality
// stays green over a stale scrape while the sheet shows a token no TV test knows. So the reach of that comparison
// is pinned here rather than left as a footnote: both tables must stay declared literals with nothing appending to
// them, and if they stop being so, the parity design has to change (a versioned list on the wire) instead of the
// assertion quietly becoming partial.
const qsrc = read('hub/core/quality.js');
check(/^(?:const|let|var)\s+BANDS\s*=\s*\[/m.test(qsrc) && /^(?:const|let|var)\s+GRADES\s*=\s*\[/m.test(qsrc),
  'the hub\'s band and grade tables are declared literals — what the parity comparison actually reads');
// Declarations are removed before the reassignment hunt rather than excluded with lookbehind: a real rebind reads
// `BANDS = [` at some later point, and that is the same text a declaration starts with.
const qDeclFree = qsrc.replace(/^(?:const|let|var)\s+(?:BANDS|GRADES)\s*=/gm, '');
check(!/\b(?:BANDS|GRADES)\s*=[^=]/.test(qDeclFree) &&
  !/\b(?:BANDS|GRADES)\.(?:push|concat|splice|sort|reverse|unshift)\s*\(/.test(qsrc),
  'and nothing reassigns or appends to them at run time — a dynamic vocabulary would make literal parity partial, not wrong');

// The boundary above reads one file, and qa-runner named the two escapes that leaves in principle: a module
// reaching across (`quality.BANDS.push(…)` in hub/index.js never passes a regex over core/quality.js), and the
// Kotlin table's own literal-ness, which the comparison scrapes but this check did not constrain. Neither escape
// exists today — grep finds `\bBANDS\b|\bGRADES\b` nowhere outside quality.js — so this closes a seam rather than
// fixing a hole, and it costs a loop. Scan scope is deliberate: every `.js` under hub/, because cross-module
// mutation is the escape; and only `core/` on the Kotlin side, because `BANDS`/`GRADES` are short generic names that
// would collide with unrelated code further out in the app tree.
const walk = (dir, ext, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, ext, out);
    else if (e.name.endsWith(ext)) out.push(full);
  }
  return out;
};
const MUTATED = /\b(?:BANDS|GRADES)\.(?:push|concat|splice|sort|reverse|unshift|add|set)\s*\(/;
const reboundIn = (src) => src.replace(/^(?:const|let|var)\s+(?:BANDS|GRADES)\s*=|^\s*(?:private |internal )?val\s+(?:BANDS|GRADES)\s*=/gm, '');
const offenders = [];
for (const f of walk(path.join(ROOT, 'hub'), '.js')) {
  const src = fs.readFileSync(f, 'utf8');
  if (MUTATED.test(src) || /\b(?:BANDS|GRADES)\s*=[^=]/.test(reboundIn(src))) offenders.push(path.relative(ROOT, f));
}
check(offenders.length === 0,
  'no hub module rebinds or appends to the band/grade tables from outside their own file',
  offenders.join(', ') || 'every .js under hub/ scanned');
const kotlinCore = walk(path.join(ROOT, 'app', 'src', 'main', 'java', 'com', 'scenix', 'tv', 'core'), '.kt')
  .map((f) => fs.readFileSync(f, 'utf8')).join('\n');
check(/(?:private |internal )?val BANDS\s*=\s*listOf\(/.test(facts) && /(?:private |internal )?val GRADES\s*=\s*listOf\(/.test(facts),
  'the television\'s own tables are declared as immutable literals — the parity claim holds for both sides');
check(!MUTATED.test(kotlinCore),
  'and nothing in the core package appends to them at run time',
  'scanned every .kt under com/scenix/tv/core');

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
  // A zero exit status from gradle proves only that some code passed at some point. qa-runner measured it at
  // `c14c55a`: the same arguments back-to-back answered `UP-TO-DATE` in 436 ms while executing nothing, serving a
  // report another run had written — and unlike the stale-classes and old-APK traps in the same family, there is
  // no failure text to notice, only a duration that looks like a fast machine. So ask for execution, then read
  // the evidence rather than the status: the report must be newer than this run started, and its counts are what
  // the ok line reports. A cached answer can no longer be mistaken for a verdict.
  const startedAt = Date.now();
  const r = spawnSync('./gradlew', ['testDebugUnitTest', '--tests', '*QualityParityTest*', '--offline', '--rerun-tasks'], {
    cwd: path.join(ROOT, 'app'),
    env: { ...process.env, JAVA_HOME: jdk, ANDROID_HOME: sdk },
    encoding: 'utf8',
    timeout: 900_000,
  });
  const report = path.join(ROOT, 'app', 'build', 'test-results', 'testDebugUnitTest',
    'TEST-com.scenix.tv.core.QualityParityTest.xml');
  let stat = null;
  try { stat = fs.statSync(report); } catch { /* no report at all */ }
  const counts = stat ? (fs.readFileSync(report, 'utf8').match(/tests="(\d+)" skipped="(\d+)" failures="(\d+)" errors="(\d+)"/) || []) : [];
  if (r.status !== 0) {
    bad(`gradle testDebugUnitTest failed: ${(r.stderr || r.stdout || '').split('\n').filter(Boolean).slice(-6).join('\n         ')}`);
  } else if (!stat || stat.mtimeMs < startedAt - 5_000) {
    bad('gradle exited 0 but wrote no fresh JUnit report — the task was served from cache, so nothing was executed here',
      `report: ${report}` + (stat ? ` mtime ${new Date(stat.mtimeMs).toISOString()} vs run start ${new Date(startedAt).toISOString()}` : ' (missing)') +
      '\n         a green that ran nothing is worse than an abstain that says so; this step now asks for --rerun-tasks');
  } else if (counts.length < 5) {
    bad('the JUnit report exists but its counts could not be read — the ok line would have been a claim without evidence',
      `first line: ${fs.readFileSync(report, 'utf8').split('\n').find((l) => l.includes('<testsuite')) || '(no testsuite element)'}`);
  } else {
    const [tests, skipped, failed, errored] = counts.slice(1).map(Number);
    check(failed === 0 && errored === 0 && tests > 0 && skipped === 0,
      `gradle testDebugUnitTest executed: ${tests} tests, ${skipped} skipped, ${failed} failures, ${errored} errors ` +
      `(report written ${Math.round((Date.now() - stat.mtimeMs) / 1000)}s ago) — band/grade parsing, pin refusal, no invented pairing`);
  }
} else {
  const why = wantJvm
    ? 'no JDK/SDK/gradlew on this machine'
    : 'inside test-all, where the runner caps a quick gate at about a minute and a cold gradle under parallel load spends all of it';
  console.log(`  abstain  ${why}: the Kotlin decisions (bandOf/gradeOf tables, pinned-tier seat filtering, ` +
    'peers-unknown-is-null) were NOT executed here. The assertions above are static and structural only; ' +
    "CI's android job runs the same class via `gradlew test`.");
}

// The abstain above leans entirely on a backstop elsewhere; if that job stops running unit tests, the Kotlin
// decisions are unguarded in every fast path and only a full local run would notice. So the promise is checked
// rather than cited from memory — a workflow edit nobody thought to re-run this gate over is how an "abstain, CI
// covers it" branch quietly becomes "nothing covers it".
const wfPath = path.join(ROOT, '.github', 'workflows', 'test.yml');
if (fs.existsSync(wfPath)) {
  const yml = fs.readFileSync(wfPath, 'utf8');
  const gradleTest = yml.split('\n').find((l) => /gradlew/.test(l) && /\btest\b/.test(l));
  // Deliberately loose on the command itself — any single line naming gradlew and `test` passes, so flag churn
  // (--no-daemon, --stacktrace, a renamed task like testDebugUnitTest) cannot break this by accident. The shape
  // that does break it is indirection: if test execution moves into a wrapper script, follow the reference and
  // read that file rather than deleting the check, because the net still has to be real somewhere.
  check(!!gradleTest,
    'the android CI job still runs `gradlew test`, which is what makes abstaining from gradle here acceptable',
    gradleTest || 'no line in test.yml both invokes gradlew and names `test` — if CI now shells out to a script, ' +
      'point this check at that script instead of removing it; the claim this guards is that the tests run, not ' +
      'that they are spelled in YAML');
} else {
  bad('no .github/workflows/test.yml to confirm the JVM backstop against',
    'the abstain branch claims CI executes QualityParityTest; without the workflow file that claim is unchecked');
}

console.log(failures ? `\n${failures} standalone-parity check(s) failed` : `\nstandalone quality parity: all ${passed} checks passed`);
process.exit(failures ? 1 : 0);
