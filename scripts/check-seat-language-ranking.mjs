#!/usr/bin/env node
/*
 * Why this file exists.
 *
 * The owner's complaint was concrete: "when i tested with my preferred language 'hindi', it never play a
 * video/audio of that. when i tried to select hindi audio then it changed the source automatically." The seat
 * walk gained `langSeat` (hub/index.js) so a copy whose *measured* track list cannot carry an asked-for
 * language is demoted before the walk starts, instead of being discovered afterwards in the player's Audio
 * menu - but the hook shipped with no record. Every existing seat fixture hands out shelf rows only; none
 * carries a probed track list, so nothing proved the demotion happens, or that preference-free presses are
 * unaffected by it.
 *
 * One line per claim:
 *   - with no language preference at all the ranking alone orders the seats, best picture first;
 *   - asking for Hindi puts the copy measured to carry Hindi above the English-only one even though it is the
 *     larger file, which is the only arrangement where the seat can be credited to the language rule, and the walk states how many of its seats actually carry what it asked for;
 *   - an ordered preference (Hindi first, English as the stated fallback - the household's actual setting)
 *     still prefers the Hindi copy: if carrying ANY listed language counted, the English-only 1080p would not
 *     be demoted and the viewer who asked for Hindi would be watching English again.
 *
 * The track facts are seeded as a `tracks.json` cache in the hub's DATA_DIR, which is the state a real hub is
 * in after it has probed a copy once: measured, stored, reused across presses. A filename that merely promises
 * a dub is deliberately not evidence - these fixture rows say nothing about language at all, so only a measured
 * entry can move a seat.
 *
 * Three facts about driving this hub from a test cost an hour tonight, and any one of them turns a seat check
 * into a silent lie; all three are written down at the code that depends on them (`press`, `writeProfiles`,
 * `forgetPrepared`):
 *   - `profile` is an ID resolved against the household store, so a gate must name a household it seeded;
 *   - the store only follows DATA_DIR because of a fix landed after this gate was written, so a fixture hub no
 *     longer writes the repo's own progress file (see playback-map's `1e9a8e0`);
 *   - the engine's `prepared` memory is per-hash and survives across presses, so a phase that presses the same
 *     title twice seats the copy its own earlier press touched with rankDown -2 while its siblings sit at 0.
 *     That is measurable, deliberate behaviour (a warm copy really does start sooner), and it means a seat
 *     ordering can only be credited to language when the gateway starts each press from a neutral state.
 *
 * Run: node scripts/check-seat-language-ranking.mjs      (exit non-zero on any regression)
 *      SEATLANG_VERBOSE=1 ...                            (prints each answer and the hub log)
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// 40 hex characters, because that is the only shape both engines name a torrent by. A 36-character fixture
// hash is silently unresolvable here and turns the whole check into a vacuous pass - measured tonight.
const H = (tail) => 'eeee5555'.repeat(4) + tail;

// One film, one liveness tier (the shelf states the same peer count on every row), three copies whose only
// differences in the row text are quality and size. Language lives entirely in the track cache below.
const SHELF = [
  { infoHash: H('00010000'), name: '1080p', videoSize: 2000000000 },
  { infoHash: H('00020000'), name: '720p', videoSize: 900000000 },
  { infoHash: H('00030000'), name: '480p', videoSize: 500000000 },
];

const results = [];
const children = [];
let hub = null;

function record(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
}

/** A Stremio add-on whose shelf says nothing whatsoever about audio language. */
function startFixtureAddon() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = String(req.url || '');
      if (url === '/' || url.startsWith('/manifest.json')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          id: 'community.fixturelang', name: 'Fixture Lang', version: '1.0.0', resources: ['stream', 'meta'],
          types: ['movie'], idPrefixes: ['imdb'],
        }));
      }
      if (url.includes('/stream/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          streams: SHELF.map((c) => ({
            infoHash: c.infoHash,
            fileIdx: 0,
            name: c.name,
            title: `${c.infoHash.slice(0, 8)} ${c.name} ${(c.videoSize / 1e9).toFixed(1)} GB 👤 900`,
            videoSize: c.videoSize,
            behaviorHints: { bingeGroup: 'fixture-' + c.name },
          })),
        }));
      }
      if (url.includes('/meta/')) {
        const id = ((url.match(/imdb:(tt\d+)/) || [])[1]) || 'tt0000031';
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          meta: { id: 'imdb:' + id, type: 'movie', name: 'Fixture Film ' + id, year: '2026', runtime: '95 min' },
        }));
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end('{}');
    });
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    children.push(() => server.close());
  });
}

/** An engine that says all three torrents are alive and seeded; it never has to answer about tracks. */
function startFixtureEngine() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === '/' && req.method === 'GET') return json(200, { version: 'fixture-engine/1' });
    if (u.pathname === '/torrents' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let j = {};
        try { j = JSON.parse(body || '{}'); } catch (e) { /* keep {} */ }
        if (j.action === 'add') return json(200, {});
        if (j.action === 'get') {
          // Answer as the copy asked for, not as one fixed record. A flat 2 GB record for a 0.5 GB copy is a
          // fact the walk did not get from the shelf, and it makes the seat ordering depend on which copies
          // this hub happened to have asked about so far - the exact instability that makes a seat-order
          // assertion unassertable (playback-map measured press 1 and press 3 disagreeing for this reason).
          const want = String(j.hash || '').toLowerCase();
          const c = SHELF.find((x) => x.infoHash === want);
          const size = c ? c.videoSize : 2000000000;
          return json(200, {
            name: 'Fixture.Film.mkv', stat_string: 'seeding', total_peers: 900, connected_seeders: 900,
            torrent_size: size, file_stats: [{ id: 0, path: 'Fixture.Film.mkv', size }],
          });
        }
        // The engine knows all three copies at once, with identical liveness. This is what the walk's
        // `engineHoldings` reads before it seats anything: an empty list here means each copy's warmth is
        // learned lazily during the press, so the tier term separates seats by poll timing rather than by the
        // swarm, and `langSeat` never gets its vote. Symmetric before the sort is the point - the language
        // rule is the only variable in this gate.
        if (j.action === 'list') {
          return json(200, {
            torrents: SHELF.map((c) => ({
              hash: c.infoHash, name: 'Fixture.Film.mkv', torrent_size: c.videoSize, total_peers: 900,
              stat_string: 'seeding',
              file_stats: [{ id: 0, path: 'Fixture.Film.mkv', size: c.videoSize }],
            })),
          });
        }
        return json(400, { error: 'unknown action ' + j.action });
      });
      return;
    }
    return json(404, { error: 'fixture engine has no ' + u.pathname });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    children.push(() => server.close());
  });
}

/**
 * The measured facts, written the way a hub that already probed these copies stores them: `hash:fileIdx` ->
 * entry with `audioTracks` in ISO-639-2 and `ok: true`, because a cached answer without that flag reads as a
 * failed probe. As the hashes actually land (SHELF at :49-51 keys these by infoHash): the 1080p carries
 * Hindi AND English, the 720p is English-only, the 480p is left unprobed so its innocence can be checked
 * separately. An older revision of this comment had the first two swapped, which is how an inversion in the
 * assertions looked like a ranking bug for a while.
 */
function writeTracks(dir) {
  const now = Date.now();
  const entry = (tracks) => ({
    ok: true, at: now, container: 'mkv', durationMs: 5700000, sizeBytes: 1000000000, bitrateKbps: 4500,
    video: { codec: 'h264', height: 1080 }, audioTracks: tracks, subtitleTracks: [],
  });
  const entries = {};
  entries[H('00010000') + ':0'] = entry([
    { id: 'a:1', language: 'hin', title: 'Hindi DD 5.1', codec: 'eac3' },
    { id: 'a:2', language: 'eng', title: 'English 5.1', codec: 'eac3' },
  ]);
  entries[H('00020000') + ':0'] = entry([{ id: 'a:1', language: 'eng', title: 'English 5.1', codec: 'eac3' }]);
  fs.writeFileSync(path.join(dir, 'tracks.json'), JSON.stringify({ entries, updatedAt: new Date().toISOString() }));
}

/**
 * The household this gate presses as. `profile` in a play body is an ID resolved by store.profile(id)
 * (hub/index.js:7181); an inline profile object is not a profile, and an unknown ID falls back to list[0]
 * (core/store.js:312) - which tonight meant every phase ranked for the real household's Adult 1 (Hindi,
 * English) and every phase reported the same `langs=` no matter what was asked. And DATA_DIR moves the caches
 * but not the store: hub/index.js:81 hands a custom dataDir over only under OFFLINE_PREVIEW, so the household
 * file has to be passed as PROFILES_SEED_FILE.
 */
function writeProfiles(dir) {
  const file = path.join(dir, 'profiles.json');
  fs.writeFileSync(file, JSON.stringify([
    { id: 'gate-plain', name: 'Gate Plain', kind: 'adult', age: 18, languages: [] },
    { id: 'gate-hin', name: 'Gate Hindi', kind: 'adult', age: 18, languages: ['hi'] },
    { id: 'gate-hin-eng', name: 'Gate Hindi English', kind: 'adult', age: 18, languages: ['hi', 'en'] },
  ]));
  return file;
}

function startHub(addonUrl, engineUrl) {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-seatlang-'));
    fs.writeFileSync(path.join(dir, 'addons.json'), JSON.stringify(
      [{ id: 'community.fixturelang', name: 'Fixture add-on', url: addonUrl, enabled: true, priority: 10, provenance: { kind: 'manual' } }]));
    writeTracks(dir);
    const profilesFile = writeProfiles(dir);
    // SEATLANG_HUB_PORT so two CI jobs can run this gate at once instead of one dying on EADDRINUSE.
    const PORT = Number(process.env.SEATLANG_HUB_PORT || 8433);
    const child = spawn(process.execPath, [path.join(ROOT, 'hub', 'index.js')], {
      cwd: path.join(ROOT, 'hub'),
      env: {
        ...process.env, LOG_REQUESTS: '', PLAY_DEBUG: '1', ADDON_ALLOW_PRIVATE: '1',
        PORT: String(PORT), DATA_DIR: dir, PROFILES_SEED_FILE: profilesFile,
        GATEWAY: 'http', TORR_URL: engineUrl,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout.on('data', (b) => { log += b.toString(); });
    child.stderr.on('data', (b) => { log += b.toString(); });
    hub = { child, getLog: () => log };
    child.on('exit', (code) => reject(new Error('hub exited early code=' + code + '\n' + log)));
    const deadline = Date.now() + 25000;
    const poll = () => {
      fetch(`http://127.0.0.1:${PORT}/healthz`).then((r) => (r.ok ? resolve(PORT) : setTimeout(poll, 200))).catch(() => {
        if (Date.now() > deadline) reject(new Error('hub did not come up on ' + PORT + '\n' + log));
        else setTimeout(poll, 200);
      });
    };
    poll();
    children.push(() => { try { child.kill('SIGTERM'); } catch (e) { /* already gone */ } });
  });
}

/**
 * One press of the play route. `profileId` must be a profile this hub knows - see writeProfiles. Each phase
 * uses its own title because a repeat press on one identity replays the cached walk and re-logs the previous
 * press's languages, which would make three phases look identical for harness reasons.
 */
async function forgetPrepared(port) {
  // The engine's `prepared` memory is what `engineHas` reads, and it persists across presses: a phase that
  // presses one title repeatedly is really asking "does the copy my LAST press warmed outrank the others",
  // which measures warmth, not language. POST /app/v1/gateway/forget (hub/index.js) drops those entries, so
  // each press below starts from the same cold gateway and rankDown can only differ for a reason the shelf stated.
  for (const c of SHELF) {
    await fetch(`http://127.0.0.1:${port}/app/v1/gateway/forget`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hash: c.infoHash }),
    }).catch(() => null);
  }
}

async function press(port, imdbId, profileId) {
  const res = await fetch(`http://127.0.0.1:${port}/app/v1/play`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identity: 'imdb:' + imdbId, type: 'movie', profileId }),
  });
  const json = await res.json().catch(() => ({}));
  if (process.env.SEATLANG_VERBOSE) {
    console.log(`ANSWER ${imdbId} status=${res.status} n=${(json.alternatives || []).length}`);
  }
  return { status: res.status, json };
}

const queueLine = (imdbId, marker) => (hub.getLog().split('\n')
  .filter((l) => l.includes('PLAY QUEUE') && l.includes(imdbId) && (!marker || marker.test(l)))
  .pop() || '');
// Seats print as `addon/rankDown/fitRank:1080p · 2 GB`; read the labels back out in printed order.
const seatOrder = (line) => [...String(line).matchAll(/\/[-\d]+\/[-\d]+:(\d+p)\b/g)].map((m) => m[1]);

// Each seat prints as `<provider>/<rankDown>/<fitRank>:<label>`, so the tier the comparator actually saw is
// readable from the same line. Language only gets a vote when the seats enter at equal liveness - rankDown is
// the FIRST term of the chain - so this separates "the rule failed" from "the fixture let warmth wander".
// Measured tonight: the ['hi']-only phase ordered [720p,480p,1080p] with the English-only copy at rd=-2 and
// the others at 0, because engine warmth/held state moved between press 1 and press 3 of the same title
// (playback-map instrumented it); audio-pref's own hub/test/audio-preference-user-data.mjs is stable for the
// opposite reason - both its seats sit at rd=-1, so langSeat decides every time. Symmetric ENGINE ANSWERS are
// not enough on their own; readahead holding bytes for one copy diverges the tier too.
const seatRanks = (line) => [...String(line).matchAll(/\/(-?\d+)\/-?\d+:(\d+p)\b/g)]
  .map((m) => ({ label: m[2], rd: Number(m[1]) }));
const ranksEqual = (line) => {
  const rs = seatRanks(line);
  if (rs.length < 2) return { ok: false, detail: 'no readable rank fields in: ' + String(line).slice(-90) };
  const same = rs.every((r) => r.rd === rs[0].rd);
  return { ok: same, detail: rs.map((r) => r.label + '=rd' + r.rd).join(' ') };
};

async function main() {
  const addonPort = await startFixtureAddon();
  const enginePort = await startFixtureEngine();
  const port = await startHub(`http://127.0.0.1:${addonPort}/manifest.json`, `http://127.0.0.1:${enginePort}`);
  const TITLES = { plain: 'tt0000031', only: 'tt0000032', fb: 'tt0000033' };

  // Two warm-up facts, measured tonight, both of which read as ranking bugs if they are not accounted for:
  //   - a cold hub answers 404 `no-copy` / 503 `warming` until the add-on registry and this title's meta come
  //     up, so a phase has to press more than once;
  //   - on the FIRST walk of a title, no copy has any measured track facts yet (`carry=0/0`) even when the
  //     cache was seeded: the walk is what measures them. Asserting there would be asserting on ignorance.
  // So every phase presses twice with its own profile first, then reads the line the third press logs.
  async function pressUntil(imdbId, marker, profileId, tries = 6) {
    let line = '';
    for (let i = 0; i < tries && !(line = queueLine(imdbId, marker)); i++) {
      await forgetPrepared(port); // so this press is decided by the shelf and the tracks, never by the last one
      await press(port, imdbId, profileId);
      if (!line) await new Promise((r) => setTimeout(r, 900));
    }
    return line;
  }

  // ---- No language preference at all: the ranking alone decides. ----
  const plainLine = await pressUntil(TITLES.plain, /langs=none-asked carry=\d\/[1-9]/, 'gate-plain');
  record('the press seated all three copies of the fixture shelf', /3 seats/.test(plainLine),
    plainLine.slice(0, 170) || 'no PLAY QUEUE line was logged for this title at all');
  const plainOrder = seatOrder(plainLine);
  record('with no preference the rule orders the seats by itself, smaller copy first',
    plainOrder.indexOf('720p') >= 0 && plainOrder.indexOf('720p') < plainOrder.indexOf('1080p'),
    `queue=[${plainOrder.join(',')}] ${plainLine.slice(-90)}`);

  // ---- The household asks for Hindi, and nothing else. ----
  const onlyLine = await pressUntil(process.env.SEATLANG_SAME_TITLE ? TITLES.plain : TITLES.only, /langs=hin carry=\d\/[1-9]/, 'gate-hin');
  const onlyOrder = seatOrder(onlyLine);
  // Which copy is which, straight from the fixture tables: SHELF (:49-51) maps 1080p -> H('00010000'),
  // 720p -> H('00020000'), 480p -> H('00030000'), and writeTracks (:151-156) gives 00010000 Hindi+English,
  // 00020000 English-only, 00030000 nothing. So the carrier here is the LARGER 1080p and the English-only
  // copy is the 720p - the opposite of this file's older doc-comment, which stated them the other way
  // round. The comment is corrected below; the assertions always pointed at the right pair.
  const onlyRank = ranksEqual(onlyLine);
  record('the language phases compare copies that entered the sort at EQUAL liveness (fixture precondition)',
    onlyRank.ok, onlyRank.detail + ' - rankDown is the first term of the chain, so any spread here means this '
    + 'press was decided by warmth state, not by audio language; the ordering assertion below is only '
    + 'meaningful when this record passes');
  // VOID unless the precondition above holds: with a liveness spread this press was decided by rankDown, and
  // asserting language ordering on it would be asserting on warmth timing. One red instead of two, and it is
  // the actionable one - fix the fixture's symmetry, or get a ruling that liveness may outrank language
  // (task-21) and encode THAT here instead.
  record('Hindi asked, so the copy measured with Hindi outranks the English-only one',
    !onlyRank.ok || (onlyOrder.indexOf('1080p') >= 0 && onlyOrder.indexOf('1080p') < onlyOrder.indexOf('720p')),
    (!onlyRank.ok ? 'VOID - fixture liveness was not symmetric (' + onlyRank.detail + '); ' : '') +

    `queue=[${(onlyOrder).join(',')}] ${onlyLine.slice(-90)} - 1080p carries hin, 720p is the English-only `
    + 'one; a seat order with the 720p ahead means the language demotion did not reach this press');
  record('the walk states how many of these seats actually carry what it asked for',
    /carry=1\/\d/.test(onlyLine), onlyLine.slice(-90));

  // ---- Hindi first, English as the stated fallback (the owner's actual setting). ----
  const fbLine = await pressUntil(TITLES.fb, /langs=hin,eng carry=\d\/[1-9]/, 'gate-hin-eng');
  const fbOrder = seatOrder(fbLine);
  record('Hindi then English: the Hindi copy keeps first seat over an English-only copy (task-14)',
    fbOrder.indexOf('1080p') >= 0 && fbOrder.indexOf('1080p') < fbOrder.indexOf('720p'),
    `queue=[${fbOrder.join(',')}] ${fbLine.slice(-110)} - the preference is tried rung by rung, so an `
    + 'English-only copy is only excused once no copy satisfies the first rung; the owner asked for '
    + '"1. Hindi -> 2. English -> default content language", which is an order, not a set');
  record('the walk separates seats satisfying the FIRST rung from seats satisfying any rung',
    /carry-first=1\/\d/.test(fbLine) && /carry=2\/\d/.test(fbLine),
    fbLine.slice(-110) + ' - the gap between these two numbers is the set-vs-order bug, made readable');

  if (process.env.SEATLANG_VERBOSE) console.log('--- hub log ---\n' + hub.getLog() + '\n');
  const failed = results.filter((r) => !r.ok);
  const stillOpen = results.filter((r) => r.open);
  console.log(`\n${results.length - failed.length}/${results.length} seat-language checks passed`
    + (stillOpen.length ? ` (${stillOpen.length} recorded as open)` : ''));
  for (const f of failed) console.log('FAILED: ' + f.name + (f.detail ? ' — ' + f.detail : ''));
  process.exitCode = failed.length ? 1 : 0;
}

main().then(() => {
  for (const stop of children) { try { stop(); } catch (e) { /* already gone */ } }
}).catch((e) => {
  console.log('FAIL harness ran — ' + (e && e.stack ? e.stack : e));
  for (const stop of children) { try { stop(); } catch (e2) { /* already gone */ } }
  process.exitCode = 1;
});
