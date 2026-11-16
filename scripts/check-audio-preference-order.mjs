#!/usr/bin/env node
/*
 * Fast, headless guard for the ordered audio preference (task-13). Auto-discovered by
 * scripts/test-all.mjs because of the `check-` prefix. It reads source and fixture data only — no
 * emulator, no network — so it stays in the quick tier.
 *
 * What it holds the player to, in one sentence each:
 *   - the household's order is fetched as user data and put into the selection parameters BEFORE prepare;
 *   - a copy's rows are matched by the language written on them, never by index or position;
 *   - nothing in the decision path contains a language constant — for audio rows or for text rows,
 *     because the household named ONE ordered list and meant it for what they hear and what they read;
 *   - a pick the current copy can satisfy changes the track without re-opening the title;
 *   - the proof fixtures are shaped so an index-carrying player would actually be caught.
 *
 * What it does NOT prove: that a real media3 build selects the stream it says it does. That is
 * scripts/audio-pref-proof.mjs, which needs a device and is deliberately not auto-discovered.
 * Behavioural cases for the matching rules themselves live in
 * app/src/test/java/com/scenix/tv/core/AudioPreferenceTest.kt (gradle testDebugUnitTest).
 */
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const APP = path.join(REPO, 'app/src/main');
const PLAYER = path.join(APP, 'java/com/scenix/tv/PlayerActivity.kt');
const PREF = path.join(APP, 'java/com/scenix/tv/core/AudioPreference.kt');
const FIXTURE = path.join(APP, 'assets/fixtures-ap/home.json');
const FIXTURE_ENG = path.join(APP, 'assets/fixtures-ap-eng/home.json');

const src = fs.readFileSync(PLAYER, 'utf8');
const prefSrc = fs.readFileSync(PREF, 'utf8');
const lines = (file, text) => text.split('\n').map((l, i) => `${path.basename(file)}:${i + 1}: ${l}`);
const lineOf = (text, needle) => text.slice(0, text.indexOf(needle)).split('\n').length;

let fails = 0;
let ran = 0;
const ok = (name, pass, detail = '') => {
  ran++;
  if (!pass) fails++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '\n      ' + detail : ''}`);
};

/** Body of `private fun name(...) { ... }`, found by brace matching from the declaration. */
function funBody(text, file, decl) {
  const start = text.indexOf(decl);
  if (start < 0) throw new Error(`${path.basename(file)}: no declaration matching "${decl}"`);
  let i = text.indexOf('{', start);
  if (i < 0) throw new Error(`${path.basename(file)}: unterminated body for "${decl}"`);
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    if (text[j] === '{') depth++;
    else if (text[j] === '}') { depth--; if (depth === 0) return text.slice(i, j + 1); }
  }
  throw new Error(`${path.basename(file)}: unbalanced braces after "${decl}"`);
}

// A language constant would look like "hin" or "eng" in a string literal. Comments are allowed to name
// languages in prose — a rule nobody can follow is a rule nobody can audit — but code may not.
const LANG_LITERAL = /"(hin|eng|hi|en|tam|ta|pa|pan|ur|urd|ben|bn|tel|ml|kan|guj|mar)"/g;
const literalsIn = (body) => [...new Set([...body.matchAll(LANG_LITERAL)].map((m) => m[0]))];

/* ------------------------------------------------- the order is user data ---- */

ok('player asks the hub for the profile\'s ordered list',
  /api\.prefs\(profileId\)/.test(src) && /optJSONArray\("audioLanguages"\)/.test(src),
  lines(PLAYER, src).find((l) => /audioLanguages/.test(l)) || 'no audioLanguages read');

ok('the source of the order is reported, so a stale cache cannot pass as live data',
  /src=\$prefAudioSource/.test(src) && /src=\$prefSubSource/.test(src),
  lines(PLAYER, src).filter((l) => /src=\$pref(Audio|Sub)Source/.test(l)).join('\n'));

const rankBody = funBody(src, PLAYER, 'private fun applyAudioRanking');
ok('the ordered list goes into TrackSelectionParameters through the plural API',
  /setPreferredAudioLanguages\(\*?ranked/.test(rankBody),
  lines(PLAYER, src).find((l) => /setPreferredAudioLanguages/.test(l)) || 'no setPreferredAudioLanguages call');

const prepareIdx = src.indexOf('p.setMediaItem(item, mediaStart)');
const rankCallIdx = src.indexOf('applyAudioRanking(p, audioRows)');
ok('preference is applied BEFORE the item is prepared (preparing is when media3 ranks audio)',
  prepareIdx > 0 && rankCallIdx > 0 && rankCallIdx < prepareIdx,
  `ranking at line ${lineOf(src, 'applyAudioRanking(p, audioRows)')}, setMediaItem at line ${lineOf(src, 'p.setMediaItem(item, mediaStart)')}`);

ok('ranking keeps whatever the session already decided about video and text tracks',
  /trackSelectionParameters\.buildUpon\(\)/.test(rankBody),
  'a fresh builder would silently drop the Quality rung and the subtitle pick');

const reassert = funBody(src, PLAYER, 'private fun reassertAudioRanking');
ok('a setting that arrives after the first frame re-ranks the running copy in place',
  /reassertAudioRanking\(\)/.test(src) && /setPreferredAudioLanguages|applyAudioRanking/.test(reassert) &&
  !/resolvePlay|reloadAudio|\.prepare\(\)/.test(reassert),
  lines(PLAYER, src).find((l) => /AUDIO PREF rerank/.test(l)) || 'no rerank span');

/* ------------------------------------------------------ no language is baked ---- */

const decisionBodies = [
  ['askOrder', funBody(src, PLAYER, 'private fun askOrder')],
  ['applyAudioRanking', rankBody],
  ['recordedAudioRows', funBody(src, PLAYER, 'private fun recordedAudioRows')],
  ['carriedRow', funBody(src, PLAYER, 'private fun carriedRow')],
  ['loadAudioPreference', funBody(src, PLAYER, 'private fun loadAudioPreference')],
  ['applyTextRanking', funBody(src, PLAYER, 'private fun applyTextRanking')],
  ['recordedSubRows', funBody(src, PLAYER, 'private fun recordedSubRows')],
  ['carriedSubRow', funBody(src, PLAYER, 'private fun carriedSubRow')],
  ['reassertTextRanking', funBody(src, PLAYER, 'private fun reassertTextRanking')],
  ['reassertAudioRanking', funBody(src, PLAYER, 'private fun reassertAudioRanking')],
  ['buildSubtitleSheet', funBody(src, PLAYER, 'private fun buildSubtitleSheet')],
];
// One-expression helpers have no body to brace-match; their whole rule lives on the declaration line.
const oneLiner = (decl) => src.split('\n').find((l) => l.includes(decl)) || '';
for (const [name, decl] of [['askSubOrder', 'private fun askSubOrder'], ['askOrder', 'private fun askOrder']]) {
  const found = literalsIn(oneLiner(decl));
  ok(`no hardcoded language code inside ${name}`, found.length === 0, found.join(', '));
}
for (const [name, body] of decisionBodies) {
  const found = literalsIn(body);
  ok(`no hardcoded language code inside ${name}`, found.length === 0,
    found.length ? 'found ' + found.join(', ') : '');
}
{
  // The decision layer must know shapes, not tastes: it may name the tags that mean "unstated", and
  // nothing else. Hindi/English appearing here would be a value the household never chose.
  const found = literalsIn(prefSrc).filter((s) => !/und|mis|zxx|qaa|unknown/.test(s));
  ok('core/AudioPreference.kt carries no language constant at all', found.length === 0,
    found.length ? 'found ' + found.join(', ') : '');
  ok('the unstated-language tags are treated as no answer',
    /"und"/.test(prefSrc) && /"zxx"/.test(prefSrc));
}

/* ------------------------------------------ text reads the same ordered list ---- */

const subPrefsLine = src.split('\n').find((l) => /optJSONArray\("subtitleLanguages"\)/.test(l)) || '';
ok('the household may write a reading list, and falls back to the list they wrote for hearing',
  /optJSONArray\("subtitleLanguages"\)/.test(src) && /\.ifEmpty \{ order \}/.test(src) &&
  /prefSubSource = if \(\(prefs\.optJSONArray\("subtitleLanguages"\)\?\.length\(\) \?: 0\) > 0\) "prefs" else "audio"/.test(src),
  subPrefsLine.trim() || 'no subtitleLanguages read from prefs');

const textRankBody = funBody(src, PLAYER, 'private fun applyTextRanking');
ok('the ordered list reaches the text side of TrackSelectionParameters the same way it reaches audio',
  /setPreferredTextLanguages\(\*?ranked/.test(textRankBody),
  lines(PLAYER, src).find((l) => /setPreferredTextLanguages/.test(l)) || 'no setPreferredTextLanguages call');

const textRankIdx = src.indexOf('applyTextRanking(p, subRows)');
ok('text ranking happens BEFORE prepare too — the frame is where media3 ranks tracks',
  textRankIdx > 0 && textRankIdx < prepareIdx,
  `applyTextRanking at line ${lineOf(src, 'applyTextRanking(p, subRows)')}, setMediaItem at line ${lineOf(src, 'p.setMediaItem(item, mediaStart)')}`);

ok('a subtitle row is chosen by the language written on it, never by its number in the file',
  /AudioPreference\.rowFor\(subRows, it\)/.test(src),
  lines(PLAYER, src).find((l) => /rowFor\(subRows/.test(l)) || 'no language-based subtitle resolution');

ok('a subtitle the viewer pressed is carried into the next copy by language',
  /carriedSubRow\(subRows\)/.test(src) && /chosenSubLang/.test(funBody(src, PLAYER, 'private fun chooseSub')),
  lines(PLAYER, src).find((l) => /carriedSubRow\(subRows\)/.test(l)) || 'no carry-by-language for text');

ok('pressing Off is a choice that survives a copy switch',
  /subChosen && pressedSub == null -> null/.test(src),
  lines(PLAYER, src).find((l) => /pressedSub == null -> null/.test(l)) || 'Off falls back to the next copy\u2019s default');

{
  const sortLine = oneLiner('val textOrder = askSubOrder()');
  ok('the Subtitles sheet orders languages by the household\u2019s list, not by a table of favourites',
    /askSubOrder\(\)/.test(sortLine) && literalsIn(sortLine).length === 0,
    lines(PLAYER, src).find((l) => /val textOrder = askSubOrder\(\)/.test(l)) || 'sheet does not read the ordered list');
  ok('the hardcoded language sort is gone from the player entirely',
    !/when \(it\) \{ "eng"/.test(src) && !/compareBy\(\{ when/.test(src),
    'a when()-over-language in a sort is the defect in its smallest form');
}

ok('the live text track is read back off the player, so a proof can quote what is actually selected',
  /TEXT ACTIVE lang=/.test(src) && /rows="/.test(src),
  lines(PLAYER, src).find((l) => /TEXT ACTIVE lang=/.test(l)) || 'no active-text-track span');

/* --------------------------------------------------- matched by language ---- */

ok('the copy\'s own recorded row language is what selects a track',
  /AudioPreference\.rowFor\(audioRows, it/.test(src),
  lines(PLAYER, src).find((l) => /rowFor\(audioRows/.test(l)) || 'no language-based row resolution');

const pickBlock = src.slice(src.indexOf('if (!audioChosen) {'), src.indexOf('pendingAudio = selectedAudioId'));
ok('a viewer\'s earlier pick is carried across copies by language, not by row id or position',
  /carriedRow\(audioRows\)/.test(pickBlock) && !/selectedAudioId\s*=\s*decodableAudioId\(answerAudio\)\s*\n\s*\}\s*else/.test(pickBlock),
  lines(PLAYER, pickBlock).find((l) => /carriedRow/.test(l)) || 'no carry-by-language branch');

{
  const choose = funBody(src, PLAYER, 'private fun chooseAudio');
  ok('a language this copy carries is applied to the running player without re-opening the title',
    /applyPendingTracks\(\)/.test(choose) && /restart=false/.test(choose) &&
    !/resolvePlay|\.prepare\(\)|\bopen\(/.test(choose),
    lines(PLAYER, src).find((l) => /restart=false/.test(l)) || 'no in-copy pick span');
  // Both exits into a re-resolve are named and guarded; nothing else in the method may restart the title.
  ok('the only ways out of an audio press into a re-resolve are a mix id or a copy that cannot speak it',
    (choose.match(/reloadAudio\(/g) || []).length === 2 &&
    /startsWith\("mix:"\)/.test(choose) && /reason=not-in-this-copy/.test(choose));
  ok('a language this copy does NOT carry is announced as a source change, not played silently',
    /extra\.put\("audio", language\)/.test(src) && /re-resolve=true announced=true/.test(src));
}

ok('the active track is read back off the player so a proof can quote it',
  /AUDIO ACTIVE lang=/.test(src) && /logActiveAudio\(p\)/.test(src),
  lines(PLAYER, src).find((l) => /AUDIO ACTIVE lang=/.test(l)) || 'no active-track span');

/* ------------------------------------------------------ told when short ---- */

ok('an unsatisfiable ask is announced, names the language it actually plays, and offers both ways out',
  /No \$unmetAudioAsk audio in this copy/.test(src) && /playing \$got instead/.test(src) &&
  /audioRows\.firstOrNull \{ it\.id == id \}\?\.language/.test(src),
  'the message has to pair the ask with the language now playing, not just report a miss');

{
  // The bug this replaces: the clean status line at the end of reading a play answer wiped what had just
  // been announced, so the hub's own warning and "no Hindi in this copy" vanished before they were read.
  const tail = funBody(src, PLAYER, 'private fun start(reply');
  ok('the announcement survives the status wipe at the end of the play-answer handler',
    /setStatus\(""\)/.test(tail) && /pendingAnnouncement = null/.test(tail) &&
    /if \(owed != null\) setStatus\(owed\.first, owed\.second\)/.test(tail),
    lines(PLAYER, src).find((l) => /val owed = pendingAnnouncement/.test(l)) || 'no parked announcement');
  ok('the helper that parks it is one call, not a race between two status writes',
    /= announce\(|private fun announce\(text: String, tone: String/.test(src));
}

/* ------------------------------------------------- fixtures can catch a lie ---- */

// What Settings writes for "Not set" is a BLANK at the front of the stored list
// (SettingsActivity.kt:1574 showLanguagePicker puts the picked code first and keeps the rest; picking
// "Not set" stores `""`). The player's answer has to be "nothing was asked", not "match the track that
// names no language" — one undubbed row would otherwise light up as a chosen subtitle language forever.
ok('a blank in the household list is dropped before it can rank anything',
  /fun orderOf[\s\S]{0,300}filter \{ it\.isNotEmpty\(\) \}/.test(prefSrc),
  'orderOf must strip blanks, or `["","hin"]` ranks an empty ask above Hindi');
ok('an empty ask never matches a track that names no language',
  /fun matches[\s\S]{0,300}if \(x\.isEmpty\(\) \|\| y\.isEmpty\(\)\) return false/.test(prefSrc) &&
  /fun rowFor[\s\S]{0,200}if \(want\.isEmpty\(\)\) return null/.test(prefSrc),
  'matches() and rowFor() both guard the empty string');

// A ranking handed to media3 is not the end of the decision. On a cold start the copy was already prepared
// against its own flagged row, so the language that arrives afterwards has to become the pending track too:
// `applyPendingTracks()` runs again from onTracksChanged and would otherwise re-apply the old row and undo
// the household's ask one frame later. Measured on emulator-5556, 2026-11-16 05:17 IST.
{
  const rerank = funBody(src, PLAYER, 'private fun reassertAudioRanking');
  ok('a late-arriving order takes over the pending audio track instead of only re-ranking',
    /pendingAudio = row\.id/.test(rerank) && /audioApplied = false/.test(rerank) &&
    /audioBlockedCodecs\(\)/.test(rerank),
    'reassertAudioRanking must move selectedAudioId/pendingAudio to the row its own language names');
}

// The cold start is a fixture, not a hope. `fixtures-ap-cold/` is `fixtures-ap/` byte for byte in its play
// answers — same media, same ordered lists — with the hub told to wait before answering for the profile, so
// a preference arriving after prepare is a case the proof can drive instead of a race it might one day hit.
{
  const coldPath = path.join(APP, 'assets/fixtures-ap-cold/prefs.json');
  const srvSrc = fs.readFileSync(path.join(REPO, 'app/src/main/java/com/scenix/tv/core/FixtureServer.kt'), 'utf8');
  const proofSrc = fs.readFileSync(path.join(REPO, 'scripts/audio-pref-proof.mjs'), 'utf8');
  ok('a fixture set exists whose profile answer is deliberately late',
    fs.existsSync(coldPath) && JSON.parse(fs.readFileSync(coldPath, 'utf8'))._delayMs >= 1500,
    'fixtures-ap-cold/prefs.json must carry a `_delayMs` long enough to lose the race against prepare');
  if (fs.existsSync(coldPath)) {
    const cold = JSON.parse(fs.readFileSync(coldPath, 'utf8'));
    const instant = JSON.parse(fs.readFileSync(path.join(APP, 'assets/fixtures-ap/prefs.json'), 'utf8'));
    ok('the late-answer household asked for the same lists as the instant one',
      JSON.stringify(cold.prefs.audioLanguages) === JSON.stringify(instant.prefs.audioLanguages) &&
      JSON.stringify(cold.prefs.subtitleLanguages) === JSON.stringify(instant.prefs.subtitleLanguages),
      `${JSON.stringify(cold.prefs)} vs ${JSON.stringify(instant.prefs)}`);
    const coldHome = fs.readFileSync(path.join(APP, 'assets/fixtures-ap-cold/home.json'), 'utf8');
    ok('and nothing else about it differs — the delay is the whole experiment',
      coldHome === fs.readFileSync(FIXTURE, 'utf8'),
      'fixtures-ap-cold/home.json must stay byte-identical to fixtures-ap/home.json');
    ok('the fixture hub honours the delay and caps it so no run can hang on it',
      /optLong\("_delayMs"/.test(srvSrc) && /coerceIn\(0L, 5_000L\)/.test(srvSrc),
      'FixtureServer must read `_delayMs` with an upper bound');
    ok('the proof drives that race and asks whether the late order survives',
      /pin\('fixtures-ap-cold'\)/.test(proofSrc) && /AUDIO PREF src=none/.test(proofSrc) &&
      /want=hin/.test(proofSrc),
      'a scenario must assert both that the race happened and what plays afterwards');
  }
}

// A late answer must be as readable as an early one. The prepare-time span says which language this copy
// cannot speak; if the rerank span says nothing, a run cannot tell "the copy refused the ask" from "nobody
// had asked yet" — measured 06:47 IST on emulator-5556 over a Tamil-only copy, where the only verdict in the
// log read `missing=-`.
{
  const rerankBody = funBody(src, PLAYER, 'private fun reassertAudioRanking');
  ok('a ranking that arrives after the first frame still records what the copy is missing',
    /" missing="/.test(rerankBody) && /askOrder\(\)/.test(rerankBody),
    'the rerank span needs the same want/copy/missing fields as the prepare span');
  ok('and it does not rewrite what the viewer was already told',
    !/audioUnmetLang =/.test(rerankBody),
    'a late re-rank computes its own verdict; audioUnmetLang belongs to the announcement that already ran');
}

const fix = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const fixEng = JSON.parse(fs.readFileSync(FIXTURE_ENG, 'utf8'));
const prefsA = JSON.parse(fs.readFileSync(path.join(APP, 'assets/fixtures-ap/prefs.json'), 'utf8'));
const prefsB = JSON.parse(fs.readFileSync(path.join(APP, 'assets/fixtures-ap-eng/prefs.json'), 'utf8'));
const rowsOf = (key) => fix.play[key].audioTracks.map((r) => `${r.language}@${r.id}${r.default ? '*' : ''}`);

ok('proof fixture: the two copies put the same languages under different row ids',
  rowsOf('ap-copy-720').join() !== rowsOf('ap-copy-1080').join(),
  `720p ${rowsOf('ap-copy-720').join(', ')}  vs  1080p ${rowsOf('ap-copy-1080').join(', ')}`);

ok('proof fixture: the container default is NOT the asked-for language in either copy',
  fix.play['ap-copy-720'].audioTracks.find((r) => r.default)?.language === 'eng' &&
  fix.play['ap-copy-1080'].audioTracks.find((r) => r.default)?.language === 'eng',
  'a player that only trusts the default flag plays English here and fails scenario 1');

const subRowsOf = (key) => (fix.play[key].subtitleTracks || []).map((r) => `${r.language}@${r.id}`);
ok('proof fixture: the two copies put the same SUBTITLE languages under different row ids',
  subRowsOf('ap-copy-720').join() !== subRowsOf('ap-copy-1080').join(),
  `720p ${subRowsOf('ap-copy-720').join(', ')}  vs  1080p ${subRowsOf('ap-copy-1080').join(', ')}`);
ok('proof fixture: the flagged SUBTITLE default is not the asked-for language in either copy',
  (fix.play['ap-copy-720'].subtitleTracks.find((r) => r.default)?.language === 'eng') &&
  (fix.play['ap-copy-1080'].subtitleTracks.find((r) => r.default)?.language === 'eng'),
  'a player that trusts the default flag shows English subs and fails scenario 6');
ok('proof fixture: subtitle rows are declared in both households\u2019 copies, so text is tested at all',
  Object.values(fixEng.play).every((x) => x && !Array.isArray(x.subtitleTracks) || (x.subtitleTracks || []).length > 0) &&
  JSON.stringify(fixEng.play['ap-copy-720'].subtitleTracks) === JSON.stringify(fix.play['ap-copy-720'].subtitleTracks),
  'identical media in both fixture sets: only the household\u2019s order differs');

ok('proof fixture: one household spells out a READING list, the other leaves it to what they hear',
  JSON.stringify(prefsA.prefs.subtitleLanguages) === '["hin","eng"]' &&
  (prefsB.prefs.subtitleLanguages || []).length === 0,
  `${JSON.stringify(prefsA.prefs.subtitleLanguages)} written vs ${JSON.stringify(prefsB.prefs.subtitleLanguages)} empty — ` +
  'src=prefs and src=audio are different answers and both must stay exercised');

ok('proof fixture: one copy carries neither asked-for language',
  fix.play['ap-copy-tamil'].audioTracks.every((r) => !['hin', 'eng'].includes(r.language)),
  rowsOf('ap-copy-tamil').join(', '));

ok('proof fixture: the two households left opposite orders over identical media',
  JSON.stringify(prefsA.prefs.audioLanguages) !== JSON.stringify(prefsB.prefs.audioLanguages) &&
  fix.play['ap-copy-720'].url === fixEng.play['ap-copy-720'].url,
  `${JSON.stringify(prefsA.prefs.audioLanguages)} vs ${JSON.stringify(prefsB.prefs.audioLanguages)}`);

ok('the device proof runner exists and names what it refuses to claim',
  fs.existsSync(path.join(REPO, 'scripts/audio-pref-proof.mjs')) &&
  /AUDIO PREF|AUDIO ACTIVE/.test(fs.readFileSync(path.join(REPO, 'scripts/audio-pref-proof.mjs'), 'utf8')));

// -------------------------------------------------------------------------------- the other half of the promise
const playerSrc = fs.readFileSync(path.join(REPO, 'app/src/main/java/com/scenix/tv/PlayerActivity.kt'), 'utf8');
const fixSrv = fs.readFileSync(path.join(REPO, 'app/src/main/java/com/scenix/tv/core/FixtureServer.kt'), 'utf8');

ok('a press that names a copy is answered with that copy, not with the one already playing',
  /listOf\(sourceId, source, identity\)/.test(fixSrv),
  'identity alone answers a Quality press with the same copy — measured on emulator-5556, 2026-11-16');

ok('the announcement tells a pinned level from an unmet ask using the answer’s own quality state',
  /!quality\.optBoolean\("auto"/.test(playerSrc) && /quality\.optString\("current"\)/.test(playerSrc) &&
  /Quality is set to \$it for this title/.test(playerSrc),
  'quality.auto === false + quality.current is hub/core/quality.js’s contract (hub/test/quality-tier-press.mjs); no band list is repeated player-side');

ok('both branches of that sentence are still exercised by the fixtures',
  (() => {
    const a = JSON.parse(fs.readFileSync(path.join(REPO, 'app/src/main/assets/fixtures-ap/home.json'), 'utf8'));
    const b = JSON.parse(fs.readFileSync(path.join(REPO, 'app/src/main/assets/fixtures-ap-eng/home.json'), 'utf8'));
    const pin = (o) => Object.values(o.play || {}).filter((x) => x && typeof x === 'object' && x.quality).map((x) => x.quality.auto);
    return pin(a).includes(false) && pin(a).includes(true) && pin(b).every((v) => v === true);
  })(),
  'fixtures-ap pins one copy, fixtures-ap-eng pins none');

ok('the ladder facts task-10’s sheet draws are present on every fixture copy',
  (() => {
    const a = JSON.parse(fs.readFileSync(path.join(REPO, 'app/src/main/assets/fixtures-ap/home.json'), 'utf8'));
    const rows = Object.values(a.play || {}).flatMap((x) => [x.picked, ...(x.alternatives || [])]
      .filter((r) => r && typeof r === 'object'));
    const keys = ['band', 'grade', 'gradeName', 'gradeRank', 'resolution', 'peers', 'sizeBytes'];
    return rows.length >= 6 && rows.every((r) => keys.every((k) => r[k] !== undefined && r[k] !== 0));
  })(),
  'band/grade/gradeName/gradeRank/resolution/peers/sizeBytes on picked and every alternative');

ok('the hub keeps the ordered list as user data under its own test',
  fs.existsSync(path.join(REPO, 'hub/test/audio-preference-user-data.mjs')) &&
  /the order is user data/.test(fs.readFileSync(path.join(REPO, 'hub/test/audio-preference-user-data.mjs'), 'utf8')));

console.log(fails ? `\n${fails} check(s) failed` : `\naudio preference structure holds (${ran} checks)`);
process.exitCode = fails ? 1 : 0;
