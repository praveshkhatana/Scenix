#!/usr/bin/env node
/**
 * The household's audio order is user data on this side of the wire too.
 *
 * The owner's words for task-13: "it will be based on user's selection. never put a hardcoded values. in my
 * case, i have selected 1. Hindi -> 2. English -> default content language." The player reads that list and
 * applies it rung by rung (app/src/main/java/com/scenix/tv/core/AudioPreference.kt, gated by
 * scripts/check-audio-preference-order.mjs). This file covers the half of the same promise that lives here:
 *
 *   1. "the order is user data" — /app/v1/prefs answers the stored list verbatim, in the stored order, and
 *      an app that spells the parameter `profileId` is answered as well as one that spells it `profile`.
 *   2. "flipping the stored order flips the seat" — the same two copies, pressed by two profiles whose lists
 *      are each other's reverse, are seated in the opposite order. A rule that treated the list as a SET
 *      would seat them the same way, which is exactly the bug this owner reported.
 *   3. the reading list is user data too — a written `subtitleLanguages` round-trips as its own ordered
 *      list, separate from the audio one, and a profile that never wrote one is handed the audio order;
 *   4. "hi and hin are one language" — a household that only ever wrote the two-letter code gets the copy
 *      whose measured track row is written with the three-letter code. The player has to be tolerant the
 *      same way because media3 reports `hi` for a Matroska row tagged `hin` (measured on emulator-5556,
 *      2026-11-16); if only one side tolerates it, the household's own first choice falls back.
 *
 * Copies are seeded with their measured track facts (`tracks.json`) rather than probed, so this test needs no
 * ffprobe; a filename that merely promises a dub is not evidence, and the shelf rows say nothing at all about
 * language.
 *
 * Run: node hub/test/audio-preference-user-data.mjs     (exit non-zero on any regression)
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { bootHub, die, finish } from './_hub.mjs';

// A torrent is named by 40 hex characters and nothing else; a shorter fixture hash is unresolvable and turns
 // every seat assertion below into a vacuous pass.
const H = (tail) => 'eeee5555'.repeat(4) + tail;
const ID = 'imdb:tt0000098';

// Two copies of one film speaking different languages: the big one is a Hindi dub print, the small one an
// English-only import. Mutually exclusive on purpose — a copy that speaks both satisfies either order, and a
// flip the viewer can see needs one copy per rung.
// Nothing in the shelf text says so — only the measured track cache below does.
const SHELF = [
  { infoHash: H('00010000'), name: '1080p', videoSize: 2000000000 },   // hin + eng, 2 GB
  { infoHash: H('00020000'), name: '480p', videoSize: 500000000 },    // eng only
];

const children = [];

/** A shelf that states quality, size and swarm, and never a word about audio language. */
function startAddon() {
  const server = http.createServer((req, res) => {
    const url = String(req.url || '');
    const json = (obj) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (url === '/' || url.includes('/manifest.json')) {
      return json({ id: 'community.fixtureaudio', version: '1.0.0', name: 'Fixture Audio Order',
        resources: ['stream', 'meta'], types: ['movie'], idPrefixes: ['imdb'] });
    }
    if (url.includes('/stream/')) {
      return json({ streams: SHELF.map((c) => ({
        infoHash: c.infoHash, fileIdx: 0, name: c.name,
        title: `${c.infoHash.slice(0, 8)} ${c.name} ${(c.videoSize / 1e9).toFixed(1)} GB 👤 900`,
        videoSize: c.videoSize, behaviorHints: { bingeGroup: 'fixture-audio-' + c.name },
      })) });
    }
    if (url.includes('/meta/')) {
      return json({ meta: { id: ID, type: 'movie', name: 'Fixture Film', year: '2026', runtime: '95 min' } });
    }
    return json({});
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      children.push(() => server.close());
      resolve(server.address().port);
    });
  });
}

/**
 * The measured facts, in the shape a hub that has already probed these copies keeps them: `<hash>:<fileIdx>`
 * with `ok: true` and ISO-639-2 language codes on each row — because that is what ffprobe writes into a
 * Matroska file, and it is what the app then reads back as `a:1`/`a:2` rows.
 */
const TRACKS = {
  entries: {
    [H('00010000') + ':0']: {
      ok: true, at: Date.now(), container: 'mkv', durationMs: 5700000, sizeBytes: 2000000000, bitrateKbps: 4500,
      video: { codec: 'h264', height: 1080 }, subtitleTracks: [],
      // Hindi only. A bilingual print would satisfy BOTH orders and the seat would not move, leaving this
      // test asserting the picture ladder rather than the household's list.
      audioTracks: [{ id: 'a:1', language: 'hin', title: 'Hindi 2.0', codec: 'ac3' }],
    },
    [H('00020000') + ':0']: {
      ok: true, at: Date.now(), container: 'mkv', durationMs: 5700000, sizeBytes: 500000000, bitrateKbps: 1800,
      video: { codec: 'h264', height: 480 }, subtitleTracks: [],
      audioTracks: [{ id: 'a:1', language: 'eng', title: 'English 2.0', codec: 'aac' }],
    },
  },
  updatedAt: new Date().toISOString(),
};

const results = [];
function ok(name, pass, detail) {
  results.push({ name, pass: !!pass, detail: detail || '' });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? '\n      ' + String(detail).split('\n').join('\n      ') : ''}`);
}

/** The seats in the order this hub's own log says it would try them. */
function seatOrder(hub) {
  const line = (hub.log().split('\n').filter((l) => l.includes('PLAY QUEUE') && l.includes(ID)).pop() || '');
  return { line, seats: (line.split('seats: ')[1] || '').split(' | ').filter(Boolean) };
}

(async () => {
  const addonPort = await startAddon();
  const addonsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-audio-addons-')), 'addons.json');
  fs.writeFileSync(addonsFile, JSON.stringify([{
    id: 'community.fixtureaudio', name: 'Fixture Audio Order',
    url: `http://127.0.0.1:${addonPort}/manifest.json`, enabled: true, priority: 10,
    provenance: { kind: 'manual' },
  }]));

  const hub = await bootHub({
    label: 'audio-preference-user-data',
    seedFiles: { 'tracks.json': TRACKS },
    profiles: [
      // The owner's own list, spelled out in full and in order.
      { id: 'ap-hin-first', name: 'AP Hindi First', kind: 'adult', age: 34, prefs: { audioLanguages: ['hin', 'eng'] } },
      { id: 'ap-eng-first', name: 'AP English First', kind: 'adult', age: 34, prefs: { audioLanguages: ['eng', 'hin'] } },
      // A household that wrote the two-letter code and nothing else — no prefs block at all.
      { id: 'ap-iso1', name: 'AP ISO Two Letter', kind: 'adult', age: 34, languages: ['hi'] },
    ],
    env: { ADDONS_FILE: addonsFile, ADDON_ALLOW_PRIVATE: '1', PLAY_DEBUG: '1', GATEWAY: 'off' },
  });

  try {
    // ---- group 1: the order is user data ---------------------------------------------
    const asked = await hub.get(`/app/v1/prefs?profileId=ap-hin-first`);
    const gotList = (asked.json?.prefs || {}).audioLanguages;
    ok('the order is user data: prefs answers the stored list verbatim, in the stored order',
      asked.status === 200 && Array.isArray(gotList) && gotList.join(',') === 'hin,eng',
      `status=${asked.status} audioLanguages=${JSON.stringify(gotList)}`);

    const flipped = await hub.post('/app/v1/prefs', { profile: 'ap-hin-first', prefs: { audioLanguages: ['eng', 'hin'] } });
    const afterRead = await hub.get('/app/v1/prefs?profileId=ap-hin-first');
    const afterList = (afterRead.json?.prefs || {}).audioLanguages;
    ok('a saved reversal comes back reversed — nothing re-sorts it on the way out',
      flipped.status === 200 && (flipped.json?.prefs || {}).audioLanguages?.join(',') === 'eng,hin'
      && ((afterRead.json?.prefs || {}).audioLanguages || []).join(',') === 'eng,hin',
      `post=${JSON.stringify((flipped.json || {}).prefs?.audioLanguages)} read-back=${JSON.stringify(afterList)}`);

    // put it back: group 2 presses this profile expecting Hindi first
    await hub.post('/app/v1/prefs', { profile: 'ap-hin-first', prefs: { audioLanguages: ['hin', 'eng'] } });

    // ---- group 1b: the reading list is user data on this side of the wire too ------------
    // The owner named ONE preference — what they want to hear and what they want to read. The player now
    // ranks text tracks with it (PlayerActivity.applyTextRanking), so the field it reads has to behave here:
    // a written subtitle order comes back as its own ordered list, untouched by the audio one, and a profile
    // that never wrote one is answered with the hearing list — the fallback hub/index.js:7273 applies
    // (`subtitleLanguages || p.audioLanguages`), which the player mirrors rather than reinvents.
    const wroteSubs = await hub.post('/app/v1/prefs', { profile: 'ap-eng-first', prefs: { subtitleLanguages: ['hin', 'eng'] } });
    const subRead = await hub.get('/app/v1/prefs?profileId=ap-eng-first');
    ok('a written reading list round-trips as itself, separate from the hearing list',
      wroteSubs.status === 200 && ((subRead.json?.prefs || {}).subtitleLanguages || []).join(',') === 'hin,eng'
      && ((subRead.json?.prefs || {}).audioLanguages || []).join(',') === 'eng,hin',
      `subtitleLanguages=${JSON.stringify(subRead.json?.prefs?.subtitleLanguages)} ` +
      `audioLanguages=${JSON.stringify(subRead.json?.prefs?.audioLanguages)}`);

    const neverWrote = await hub.get('/app/v1/prefs?profileId=ap-hin-first');
    const inherited = (neverWrote.json?.prefs || {}).subtitleLanguages;
    ok('a household that never wrote one is answered with the order they did write',
      Array.isArray(inherited) && inherited.join(',') === 'hin,eng',
      `subtitleLanguages=${JSON.stringify(inherited)} for a profile seeded with audioLanguages only`);

    await hub.post('/app/v1/prefs', { profile: 'ap-eng-first', prefs: { subtitleLanguages: [] } });

    // ---- group 2: flipping the stored order flips the seat ------------------------------
    // The press runs on the panel's own BitTorrent engine, so it ends without bytes here; the seats it walked
    // are what is under test, and PLAY QUEUE states them.
    const press = async (profile) => {
      const a = await hub.post('/app/v1/play', { identity: ID, type: 'movie', profile, torrentClient: true });
      return { answer: a, seats: seatOrder(hub) };
    };

    const hindiFirst = await press('ap-hin-first');
    const engFirst = await press('ap-eng-first');

    const hiSeats = hindiFirst.seats.seats.join(' | ');
    const enSeats = engFirst.seats.seats.join(' | ');
    ok('Hindi asked first: the copy measured with Hindi takes the seat over the smaller English-only one',
      hiSeats.indexOf('1080p') >= 0 && hiSeats.indexOf('1080p') < hiSeats.indexOf('480p'), hiSeats || hindiFirst.seats.line);
    ok('English asked first: the smaller English-only copy takes the seat instead',
      enSeats.indexOf('480p') >= 0 && enSeats.indexOf('480p') < enSeats.indexOf('1080p'),
      enSeats || engFirst.seats.line);
    ok('the order, not the set, is what moved the seat (each press states the list it ranked for)',
      /langs=hin,eng/.test(hindiFirst.seats.line) && /langs=eng,hin/.test(engFirst.seats.line),
      [`hin-first press: ${(hindiFirst.seats.line.match(/langs=[^ ]+.*/) || [''])[0]}`,
       `eng-first press: ${(engFirst.seats.line.match(/langs=[^ ]+.*/) || [''])[0]}`].join('\n'));

    // ---- group 3: "hi" and "hin" name one language -------------------------------------
    const iso = await press('ap-iso1');
    ok("a household that wrote 'hi' is served the copy whose measured row says 'hin'",
      /langs=hin\b/.test(iso.seats.line) && (iso.seats.seats.join(' | ')).indexOf('1080p') >= 0
      && (iso.seats.seats.join('')).indexOf('1080p') < (iso.seats.seats.join('')).indexOf('480p'),
      iso.seats.line || 'no PLAY QUEUE line for this press');

    // The player sees media3 report `hi` for a file whose row is tagged `hin`, so its matcher has to bridge
    // the same pair. This half is checked at source level — the Kotlin rule runs under its own suite, and a
    // silent narrowing of either side shows up here rather than in a viewer's ear.
    const ktFile = ['app/src/main/java/com/scenix/tv/core/AudioPreference.kt',
                    '../app/src/main/java/com/scenix/tv/core/AudioPreference.kt']
      .map((p) => path.resolve(process.cwd(), p)).find((p) => fs.existsSync(p));
    const kt = ktFile ? fs.readFileSync(ktFile, 'utf8') : '';
    const testPath = ['app/src/test/java/com/scenix/tv/core/AudioPreferenceTest.kt',
                      '../app/src/test/java/com/scenix/tv/core/AudioPreferenceTest.kt']
      .map((p) => path.resolve(process.cwd(), p)).find((p) => fs.existsSync(p));
    const ktTest = testPath ? fs.readFileSync(testPath, 'utf8') : '';
    ok('the player side bridges the same pair, in both directions, and says so in its own suite',
      /fun matches\(/.test(kt) && /\.startsWith\(/.test(kt) &&
      /matches\("hi",\s*"hin"\)/.test(ktTest) && /matches\("eng",\s*"en"\)/.test(ktTest),
      `kotlin rule found: ${!!kt}, tolerance body: ${/\.startsWith\(/.test(kt)}, ` +
      `suite asserts both directions: ${/matches\("hi",\s*"hin"\)/.test(ktTest) && /matches\("eng",\s*"en"\)/.test(ktTest)}`);

    const failed = results.filter((r) => !r.pass);
    for (const c of children) { try { c(); } catch {} }
    await hub.close();
    if (failed.length) die(new Error(`${failed.length}/${results.length} audio-preference user-data checks failed:\n`
      + failed.map((f) => 'FAILED: ' + f.name + (f.detail ? ' — ' + f.detail : '')).join('\n')));
    finish('audio-preference-user-data', `${results.length} checks: the ordered list is answered verbatim, `
      + 'flipping it flips the seat, and hi/hin are one language on both sides');
  } catch (e) {
    for (const c of children) { try { c(); } catch {} }
    try { await hub.close(); } catch {}
    die(e);
  }
})();
