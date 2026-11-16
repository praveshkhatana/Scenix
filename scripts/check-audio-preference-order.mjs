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

/* --------------------------------------------- borrowed sound, hub's words ---- */

// A pinned press that borrows its sound is the moment a viewer suspects a downgrade, so the sheet has to
// name both halves — the level the picture kept and the copy the sound came from. Those facts are the hub's
// (`quality.mixedFrom`, `quality.mixBlocked`), and a standalone backend answers with no quality object at
// all, so the player reads them optionally and falls back to words that admit the gap instead of a blank.
const mixFactsBody = funBody(src, PLAYER, 'private fun mixFacts');
ok('the pairing line is built from the hub\u2019s own mixedFrom fields, not from a provider label',
  /optJSONObject\("quality"\)/.test(mixFactsBody) && /optJSONObject\("mixedFrom"\)/.test(mixFactsBody),
  lines(PLAYER, mixFactsBody).find((l) => /mixedFrom/.test(l)) || 'no quality.mixedFrom read');
ok('a missing quality object stays optional, because standalone answers carry none',
  /\?\.optJSONObject\("quality"\)/.test(mixFactsBody) &&
  /firstOrNull \{ it\.isNotBlank\(\) \}/.test(mixFactsBody),
  lines(PLAYER, mixFactsBody).filter((l) => /optJSONObject\("quality"\)|firstOrNull/.test(l)).join('\n'));
ok('the mixed row names the donor copy instead of concatenating a provider label',
  /AudioPreference\.pairingNote\(mixFacts\(answer\)\)/.test(src) && !/"mixed from " \+/.test(src),
  lines(PLAYER, src).find((l) => /pairingNote\(mixFacts/.test(l)) || 'sheet note still builds its own sentence');

const pairingBody = funBody(prefSrc, PREF, 'fun pairingNote');
const refusalBody = funBody(prefSrc, PREF, 'fun refusalNote');
for (const [name, body] of [['pairingNote', pairingBody], ['refusalNote', refusalBody], ['mixFacts', mixFactsBody]]) {
  ok(`${name} decides without a language constant of its own`,
    literalsIn(body).length === 0, literalsIn(body).join(', '));
}
ok('an unconfirmed pairing is hedged by name, not stated as a fact about the file',
  /if \(f\.confirmed\) ""/.test(pairingBody) && /MIX_UNVERIFIED_SUFFIX/.test(pairingBody),
  lines(PREF, pairingBody).find((l) => /MIX_UNVERIFIED_SUFFIX/.test(l)) || 'no named hedge for inferred evidence');
ok('a donor this source does not name reads as unnamed rather than as an empty segment',
  /does not name/.test(pairingBody),
  lines(PREF, pairingBody).find((l) => /does not name/.test(l)) || 'no fallback wording');

// The four refusal ids are the hub's vocabulary; if either side renames one, the app silently loses the
// sentence. Read them from the hub source so the pairing is checked, not remembered.
const hubSrc = fs.readFileSync(path.join(REPO, 'hub/index.js'), 'utf8');
const blockIds = [...new Set([...hubSrc.matchAll(/'((?:no-mix-binary|handed-to-device-engine|claimed-not-proven|no-donor-for-that-language))'/g)].map((m) => m[1]))];
ok('the hub names exactly four reasons a pairing was impossible', blockIds.length === 4, blockIds.join(', '));
for (const id of blockIds) {
  ok(`refusalNote answers the hub’s "${id}" in the viewer’s terms`,
    new RegExp(`"${id}"`).test(refusalBody), lines(PREF, refusalBody).find((l) => l.includes(id)) || `no branch for ${id}`);
}
ok('an id this app has never heard produces no sentence rather than a guess',
  /else -> null/.test(refusalBody), lines(PREF, refusalBody).find((l) => /else -> null/.test(l)) || 'no unknown-id branch');
ok('the unmet-language announcement takes the hub’s reason when it gave one, and the generic wording otherwise',
  /val mixBlockedId = str\(quality, "mixBlocked"\)/.test(src) &&
  /AudioPreference\.refusalNote\(mixBlockedId/.test(src) &&
  /whyRefused\?\.let \{ "\. \$it" \} \?:/.test(src),
  lines(PLAYER, src).filter((l) => /mixBlockedId|refusalNote\(mixBlockedId|whyRefused \?:/.test(l)).join('\n'));

/* ------------------------------------- which copy a Quality press picks ---- */

// The row a viewer presses in the Quality sheet is their only description of the copy they are about to
// watch. The hub now separates the band it filed the copy under from the release name the playlist was read
// from (`playlistQuality`), so the app reads the latter for the row's prose — with the older fields still
// behind it, because a backend that never grew the key must not render a nameless row.
const sourceBody = funBody(src, PLAYER, 'private fun sourceWords');
ok('a copy row leads its prose with the release name the playlist was scraped under',
  /val scraped = str\(src, "playlistQuality"\)/.test(sourceBody) &&
  /listOf\(scraped, label\)\.firstOrNull \{ it\.isNotBlank\(\) \}/.test(sourceBody),
  lines(PLAYER, sourceBody).filter((l) => /playlistQuality|listOf\(scraped/.test(l)).join('\n'));
ok('and keeps the older names behind it so a backend without the key is never blank',
  /\.ifBlank \{ label \}/.test(sourceBody) && /\.ifBlank \{ provider \}/.test(sourceBody),
  lines(PLAYER, sourceBody).filter((l) => /ifBlank \{ (label|provider)/.test(l)).join('\n'));
ok('the leading band is stripped from the release name with release-name separators too',
  /\[\u00b7|\/\-:\.\]\?/.test(sourceBody),
  lines(PLAYER, sourceBody).find((l) => /replaceFirst\(Regex/.test(l)) || 'no strip');
(() => {
  const fx = path.join(APP, 'assets/fixtures-ap/home.json');
  const armed = fs.existsSync(fx) &&
    /"playlistQuality": "1080p BluRay/.test(fs.readFileSync(fx, 'utf8'));
  ok('a fixture copy carries a scraped release name for the proof to look for', armed,
    'fixtures-ap/home.json must arm at least one alternative with playlistQuality');
})();
(() => {
  const psrc = fs.readFileSync(path.join(REPO, 'scripts/audio-pref-proof.mjs'), 'utf8');
  ok('the proof reads the row text off the screen instead of trusting the reader',
    /BluRay/.test(psrc) && !/108\[Pp\]\\s\*·\\s\*108\[pP\]/.test('') &&
    /108\[Pp\]/.test(psrc),
    lines('audio-pref-proof.mjs', psrc).filter((l) => /BluRay|108\[Pp\]/.test(l)).slice(0, 2).join('\n'));
})();

/* ------------------------------- the disclosure another agent's gate reads ---- */

// scripts/check-audio-mix-contract.js asserts, by literal regex, that an unmeasured pairing is labelled as
// one on the picker. That wording moved into core with the rest of the mix vocabulary, so both ends are
// pinned here: the disclosure exists under a name any other gate can target instead of a phrasing, and the
// reading of the hub's `confirmed` flag stays where that gate expects it.
const pairBody = funBody(prefSrc, PREF, 'fun pairingNote');
const donorBody = funBody(prefSrc, PREF, 'fun donorRowNote');
ok('the unverified-pairing disclosure lives under one name both notes use',
  /const val MIX_UNVERIFIED_SUFFIX = "named, not measured"/.test(prefSrc),
  lines(PREF, prefSrc).find((l) => /MIX_UNVERIFIED_SUFFIX = /.test(l)) || 'no named disclosure constant');
ok('and both places a viewer can meet a borrowed sound carry it',
  /MIX_UNVERIFIED_SUFFIX/.test(pairBody) && /MIX_UNVERIFIED_SUFFIX/.test(donorBody),
  [...lines(PREF, pairBody), ...lines(PREF, donorBody)].filter((l) => /MIX_UNVERIFIED_SUFFIX/.test(l)).join('\n'));
ok('the picker still reads the hub’s confirmed flag as a boolean, not as text',
  /val confirmed = o\.optBoolean\("confirmed"\)/.test(src),
  lines(PLAYER, src).find((l) => /val confirmed = o\.optBoolean\("confirmed"\)/.test(l)) || 'flag read missing');

// The standalone backend answers the same shape with explicit JSON nulls where the hub omits a key. Android's
// optString turns a JSON null into the four-letter word, so a panel built that way shows a copy called
// "null" — the mix facts have to go through the reader that answers null as blank.
const mixBody = funBody(src, PLAYER, 'private fun mixFacts');
ok('mix facts read every answer field through the null-safe getter',
  /str\(q, "current"\)/.test(mixBody) && /str\(mixed, "band"\)/.test(mixBody) &&
  /str\(mixed, "label"\)/.test(mixBody) && !/optString\("(?:current|band|label)"\)/.test(mixBody),
  lines(PLAYER, mixBody).filter((l) => /str\(|optString\(/.test(l)).join('\n'));
ok('the refusal cause is read the same way, so a standalone null does not log an id called null',
  /val mixBlockedId = str\(quality, "mixBlocked"\)/.test(src),
  lines(PLAYER, src).find((l) => /val mixBlockedId =/.test(l)) || 'cause read not null-safe');
ok('the shared getter is the one that treats a JSON null as absent',
  /if \(o == null \|\| o\.isNull\(name\)\) def else o\.optString\(name, def\)/.test(src),
  lines(PLAYER, src).filter((l) => /isNull\(name\)/.test(l)).join('\n'));

/* ------------------------------------------ the refusal cause, on screen ---- */

// An id with no sentence is as stranded as a sentence with no producer, so the two vocabularies are read
// from their sources rather than remembered: the hub's chain in hub/index.js, and any app-side enumeration
// of the same field. Every id either side can emit must be answered by refusalNote, and refusalNote must
// not carry a branch for an id neither side emits — that is how a typo survives review.
const refuseFix = path.join(APP, 'assets/fixtures-ap-refuse/home.json');
const refusePrefs = path.join(APP, 'assets/fixtures-ap-refuse/prefs.json');
const refuseArmed = (() => {
  if (!fs.existsSync(refuseFix)) return [];
  const j = JSON.parse(fs.readFileSync(refuseFix, 'utf8'));
  return Object.values(j.play || {}).map((v) => (Array.isArray(v) ? v[0] : v))
    .filter((a) => a && a.quality && a.quality.mixBlocked)
    .map((a) => ({ id: a.quality.mixBlocked, q: a.quality }));
})();
(() => {
  const ptext = fs.readFileSync(path.join(REPO, 'scripts/audio-pref-proof.mjs'), 'utf8');

  // The lock record now carries which viewer action a holder knows it caused, so the next harness reading
  // `HELD … cause=audio` does not have to infer theft from timing. Pinned three ways: the vocabulary comes from
  // the arbiter's exported list (a rename then fails at import time instead of recording `known:false` forever),
  // the tagged sites are the presses that actually re-prepare through a fresh generation, and no call site past
  // the helper writes a bare string tag.
  ok('the proof declares the generations it causes, in the arbiter’s own vocabulary',
    /import \{[^}]*\bPLAY_CAUSES\b[^}]*\} from '\.\/bench-lock\.mjs'/.test(ptext) &&
    /if \(!PLAY_CAUSES\.includes\(cause\)\) throw/.test(ptext) &&
    /const tagCause = \(cause\) =>/.test(ptext) &&
    /tagCause\('source'\)/.test(ptext) && /tagCause\('audio'\)/.test(ptext) &&
    !/noteGeneration\('/.test(ptext),
    lines('audio-pref-proof.mjs', ptext).filter((l) => /PLAY_CAUSES|tagCause|noteGeneration/.test(l)).slice(0, 7).join('\n'));

  // The exclusivity probes are what make the printed counts mean something, so they stay pinned even though the
  // hard assertion no longer depends on them.
  ok('the panel window still samples who else can reach the serial, at both ends',
    /const foreignBench = \(\) => \[\.\.\.holders\(\)\.filter\(\(r\) => r\.live && r\.pid !== process\.pid\)/.test(ptext) &&
    /presence\(DEV\)\.filter\(\(r\) => r\.pid !== process\.pid\)/.test(ptext) &&
    /const benchAtOpen = foreignBench\(\);/.test(ptext) && /const benchAtClose = foreignBench\(\);/.test(ptext),
    lines('audio-pref-proof.mjs', ptext).filter((l) => /foreignBench|benchAtOpen|benchAtClose|presence\(DEV\)|holders\(\)/.test(l)).slice(0, 6).join('\n'));

  // The band initials come from a value that must look like a band. Order matters for honesty: the scraped
  // release name is consulted before the row's legacy `quality` key, so one token never has to mean both the
  // ladder's decision object and a file's name for this row to make sense.
  const words = funBody(src, 'PlayerActivity.kt', 'private fun sourceWords');
  const at = (needle) => words.indexOf(needle);
  ok('the band detection prefers the scraped name over the row-level legacy key',
    at('qualityWord(str(src, "playlistQuality"))') > -1 &&
    at('qualityWord(str(src, "playlistQuality"))') < at('qualityWord(str(src, "quality"))'),
    ['expected qualityWord(str(src, "playlistQuality")) ahead of qualityWord(str(src, "quality")) in sourceWords'].join('\n'));

  // This proof drives a shared serial, and the serial carries two handles: the screen and `adb reverse`. Both
  // are claimed through the one helper the runner schedules off, so the lock cannot rot into a comment.
  ok('the device proof claims the bench it drives and releases it last',
    /import \{[^}]*\bacquire\b[^}]*\bpeek\b[^}]*\} from '\.\/bench-lock\.mjs'/.test(ptext) &&
    /acquire\(DEV, \{ label: 'audio-pref-proof'/.test(ptext) &&
    /peek\(DEV\)/.test(ptext) &&
    /benchHandle\.noteReverse\(`tcp:\$\{PORT\}`/.test(ptext) &&
    /benchHandle && benchHandle\.release\(\)/.test(ptext),
    lines('audio-pref-proof.mjs', ptext).filter((l) => /bench-lock|acquire\(|peek\(|noteReverse|release\(\)/.test(l)).slice(0, 5).join('\n'));
  ok('a waiting run names the holder before it waits, so contention is visible at once',
    /held by.*pid|an abandoned lock from/.test(ptext) && /waiting up to \$\{benchWaitMs\}ms/.test(ptext),
    lines('audio-pref-proof.mjs', ptext).filter((l) => /held by|abandoned lock|waiting up to/.test(l)).slice(0, 3).join('\n'));
  // logcat is cumulative and rotates on a shared bench, so reading span N of the whole buffer charges whoever
  // filled the buffer first. The window has to be relative to a snapshot taken before the press.
  // Strictness about "a subtitle pick restarts nothing" is only owed when this run held the serial alone;
  // otherwise another harness's launch of the same title is charged to the language rule. The condition has to
  // be visible in the source, so it cannot drift back into an unconditional assert or a silent skip.
  // What the panel costs the viewer is assertable every run; which press cost it is not, until the player tags
  // each request generation with its cause. So the suite pins the claim that IS decidable — every re-ask came
  // back with a frame — plus the two claims that never depend on attribution (same copy, no rewind), and keeps
  // the exclusivity probes present so the counts stay interpretable instead of vanishing into a green.
  ok('the panel window asserts recovery, same copy and no rewind — never silence it cannot attribute',
    /const extraAsks = \(preparesAfter - preparesBefore\) \/ 2;/.test(ptext) &&
    /extraAsks <= 0 \|\| picAfter - picBefore >= extraAsks/.test(ptext) &&
    /check\(6, 'a subtitle pick kept the copy the viewer was watching'|copies\.length === 1 && copies\[0\]\.includes\('720P'\)/.test(ptext) &&
    /seenAfter\.every\(\(p\) => p >= Math\.max\(0, \.\.\.seenBefore\)\)/.test(ptext) &&
    !/!benchWasExclusive \|\| \(preparesAfter === preparesBefore && picAfter === picBefore\)/.test(ptext),
    lines('audio-pref-proof.mjs', ptext).filter((l) => /extraAsks|copies\.length|seenAfter\.every|benchWasExclusive/.test(l)).slice(0, 6).join('\n'));
  ok('the Quality-change spans are scoped to the press, not counted off the whole buffer',
    /prefsForThisPress = prefsAll\.slice\(prefsBefore\)/.test(ptext) && !/const second = prefs\[1\]/.test(ptext),
    lines('audio-pref-proof.mjs', ptext).filter((l) => /prefsAll|prefsBefore|prefsForThisPress|const second =/.test(l)).slice(0, 4).join('\n'));
})();

(() => {
})();

ok('the arm carries one answer per refusal cause, and no two causes share an answer',
  refuseArmed.length >= 2 && new Set(refuseArmed.map((r) => r.id)).size === refuseArmed.length,
  refuseArmed.map((r) => r.id).join(', ') || 'no refusal causes in the arm');
// One cause belongs to the hub's ladder (a level was pinned, and that level is a name the sentence can
// reuse), the other to the on-device backend, which has no ladder at all and sends every fact it cannot
// state as an explicit null. Proving only the first leaves the sentence this backend produces unrendered.
ok('a hub-shaped cause arrives with quality pinned and its level named',
  refuseArmed.some((r) => r.q.auto === false && typeof r.q.current === 'string' && r.q.current),
  refuseArmed.filter((r) => r.q.auto === false).map((r) => `${r.id}@${r.q.current}`).join(', '));
ok('a standalone-shaped cause arrives with explicit nulls where a television has no fact to state',
  refuseArmed.some((r) => r.q.auto === true && 'current' in r.q && r.q.current === null),
  'the standalone answer must send current as null rather than leaving it out');
// An explicit null is itself a claim: "a pairing was looked for and none was found". The on-device backend
// has nothing that could pair, so it sends no key at all — and an arm that nulls a key no emitter produces
// trains the renderer on a shape that can never arrive.
(() => {
  const suite = path.join(REPO, 'app/src/test/java/com/scenix/tv/core/AudioPreferenceTest.kt');
  ok('the level-free wording has a test, not only a device run',
    fs.existsSync(suite) &&
    /a refusal with no level to name/.test(fs.readFileSync(suite, 'utf8')),
    'AudioPreferenceTest must cover a refusal with no band to name');
})();
ok('no fixture arm nulls a key its backend would simply omit',
  !refuseArmed.some((r) => 'mixedFrom' in r.q && r.q.mixedFrom === null && r.q.auto === true),
  'standalone answers carry no mixedFrom key at all');
ok('and no answer states a refusal tier with a third kind of value',
  [path.join(APP, 'assets/fixtures-ap/home.json'), path.join(APP, 'assets/fixtures-ap-cold/home.json'),
    refuseFix].filter((p) => fs.existsSync(p)).every((p) =>
    !/"unavailable": (false|true)/.test(fs.readFileSync(p, 'utf8'))),
  'quality.unavailable is either a band name or absent; a boolean is a third answer no emitter produces');
ok('the refusal arm asks the same household question as the passing arms',
  fs.existsSync(refusePrefs) &&
  JSON.parse(fs.readFileSync(refusePrefs, 'utf8')).prefs.audioLanguages.length >= 2,
  'fixtures-ap-refuse/prefs.json must carry the ordered list');
(() => {
  // Read here rather than sharing another block's binding: this gate has tripped on a const declared inside
  // a sibling block, which is a crash in the checker and not a verdict about the player.
  const psrc = fs.readFileSync(path.join(REPO, 'scripts/audio-pref-proof.mjs'), 'utf8');
  ok('the proof watches the sentence on screen rather than trusting the code path',
    /pin\('fixtures-ap-refuse'\)/.test(psrc) && /AUDIO MIX REFUSE/.test(psrc) &&
    /No copy of this title carries that sound/.test(psrc) &&
    /id=standalone-no-mix/.test(psrc) && /cannot combine copies/.test(psrc) &&
    /no literal null on screen/.test(psrc),
    lines('audio-pref-proof.mjs', psrc).filter((l) => /fixtures-ap-refuse|AUDIO MIX REFUSE|carries that sound/.test(l)).slice(0, 3).join('\n'));
})();
ok('the player records which reason reached it, so a stranded id is visible in a log',
  /"AUDIO MIX REFUSE id=\$mixBlockedId/.test(src),
  lines(PLAYER, src).find((l) => /AUDIO MIX REFUSE/.test(l)) || 'no refusal reason logged');

// The standalone backend says it has no muxer at all; an app that only answers the hub's four leaves that
// answer silent on screen.
ok('a backend with no muxer at all gets its own sentence, naming the backend',
  /"standalone-no-mix" ->/.test(refusalBody),
  lines(PREF, refusalBody).find((l) => /standalone-no-mix/.test(l)) || 'no branch for the standalone cause');

const emitted = new Set(blockIds);
const qualityFacts = path.join(APP, 'java/com/scenix/tv/core/QualityFacts.kt');
if (fs.existsSync(qualityFacts)) {
  const qf = fs.readFileSync(qualityFacts, 'utf8');
  // That file declares its ids as named constants and lists the constants, so resolve the names before
  // comparing anything: matching quoted literals alone would read an empty vocabulary and pass the very
  // drift this check exists to catch.
  const named = new Map([...qf.matchAll(/const val ([A-Z_]+) = "([a-z-]+)"/g)].map((x) => [x[1], x[2]]));
  const m = /val MIX_BLOCKED_IDS = listOf\(([\s\S]*?)\)/.exec(qf);
  if (m) for (const tok of m[1].matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) if (named.has(tok[0])) emitted.add(named.get(tok[0]));
}
const answered = new Set([...refusalBody.matchAll(/"([a-z-]+)" ->/g)].map((x) => x[1]));
ok(`every cause either backend can emit has a sentence (${emitted.size} ids)`,
  [...emitted].every((id) => answered.has(id)),
  [...emitted].filter((id) => !answered.has(id)).join(', ') || 'all answered');
ok('and no sentence exists for a cause neither backend emits',
  [...answered].every((id) => emitted.has(id)),
  [...answered].filter((id) => !emitted.has(id)).join(', '));

console.log(fails ? `\n${fails} check(s) failed` : `\naudio preference structure holds (${ran} checks)`);
process.exitCode = fails ? 1 : 0;
