#!/usr/bin/env node
/*
 * hub/test/quality-tier-press.mjs — does a Play press honour the picture level this title was pinned to?
 *
 * hub/test/quality-tier-choice.mjs proves the ranking rule scores on `ctx.qualityTier`. This boots a real
 * hub against a fixture add-on whose three copies differ in band (2160p / 1080p / 720p) and in print grade
 * (BluRay / CAM / WEB-DL), presses Play the way the TV does, and holds the line on the parts that live in
 * the route instead of the rule:
 *
 *   - every row the hub answers with states its band, its grade and its peer count, or states nothing
 *     rather than inventing one (the owner: "all source must be there with proper peer counts + media
 *     resolution", "in some cases media also marked as SDRip, DVD, CAM, etc. it defines the video quality");
 *   - `quality: '720p'` on a press seats ONLY 720p copies, and the answer says which levels exist;
 *   - the choice is remembered for this title — the next press with no `quality` field still seats 720p,
 *     and `quality: 'auto'` releases it ("change video resolution from 'auto' to my choice for that
 *     particular title", per title, not per household);
 *   - a level nobody uploaded at is reported, never substituted for another tier behind the viewer's back.
 *
 *   node hub/test/quality-tier-press.mjs
 *
 * GATEWAY is off, so the press ends in the honest `torrents-need-gateway` 404: what is under test is which
 * copies were seated and what the answer said about them, not whether bytes flowed. A real swarm measurement
 * belongs to the seat-liveness gate (scripts/check-seat-liveness.mjs), which already owns that.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { bootHub, die, finish } from './_hub.mjs';

const ID = 'imdb:tt0000123';
const HASH = (n) => 'aaaa1111'.repeat(4) + n;

// One film, three prints. Sizes and peer counts differ enough that the automatic pick would NOT choose the
// 720p copy, so a press that lands on it can only have obeyed the explicit level.
const STREAMS = [
  {
    name: 'Movie Name (2024)\n2160p BluRay x264\n💾 9.9 GB 👤 40',
    title: 'Movie Name (2024) 2160p BluRay x264 GROUP 💾 9.9 GB 👤 40',
    infoHash: HASH('01'), behaviorHints: { filename: 'Movie.Name.2024.2160p.BluRay.x264-GRP.mkv' },
  },
  {
    // Same band, over the profile's own size ceiling. rules/size_cap.js removes it before any tier is
    // considered, which is why `quality.offered` only ever lists levels this profile can receive — a 4K
    // ask on a 12 GB cap reports "not offered" instead of seating nothing and blaming the swarm.
    name: 'Movie Name (2024)\n2160p REMUX\n💾 28.4 GB 👤 6',
    title: 'Movie Name (2024) 2160p REMUX Dolby Vision 💾 28.4 GB 👤 6',
    infoHash: HASH('04'), behaviorHints: { filename: 'Movie.Name.2024.2160p.REMUX.DV-GRP.mkv' },
  },
  {
    name: 'Movie Name (2024)\n1080p CAM x264\n💾 1.1 GB 👤 900',
    title: 'Movie Name (2024) 1080p CAM x264 💾 1.1 GB 👤 900',
    infoHash: HASH('02'), behaviorHints: { filename: 'Movie.Name.2024.1080p.CAM.x264-GRP.mkv' },
  },
  {
    name: 'Movie Name (2024)\n720p WEB-DL x265\n💾 2.6 GB 👤 3000',
    title: 'Movie Name (2024) 720p WEB-DL x265 💾 2.6 GB 👤 3000',
    infoHash: HASH('03'), behaviorHints: { filename: 'Movie.Name.2024.720p.WEB-DL.x265-GRP.mkv' },
  },
  {
    // Second copy at the pinned level, smaller file and a thinner-but-healthy swarm. The owner's order
    // inside one tier is fewer bytes first, then more peers, so this one takes the first seat even though
    // the other copy has seven times the hands on it.
    name: 'Movie Name (2024)\n720p WEB-RIP x264\n💾 900 MB 👤 400',
    title: 'Movie Name (2024) 720p WEB-RIP x264 💾 900 MB 👤 400',
    infoHash: HASH('05'), behaviorHints: { filename: 'Movie.Name.2024.720p.WEBRip.x264-GRP.mkv' },
  },
];

const children = [];
function startAddon() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (obj) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === '/manifest.json') {
      return json({ id: 'community.fixturequality', version: '1.0.0', name: 'Fixture quality add-on',
        resources: ['stream'], types: ['movie'], idPrefixes: ['imdb:'] });
    }
    // The protocol's stream route is /stream/<type>/<id>.json; the id carries its own `imdb:` prefix.
    if (/^\/stream\/(movie|series)\/.+\.json$/.test(u.pathname)) return json({ streams: STREAMS });
    return json({ streams: [] });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      children.push(() => server.close());
      resolve(server.address().port);
    });
  });
}

let group = 0;
const ok = (m) => { group++; console.log('  ok  ' + m); };

(async () => {
  const addonPort = await startAddon();
  // ADDONS_FILE is the one env the hub's own addon loader honours, so the fixture list lives outside the
  // shared tree — no writing into somebody else's DATA_DIR.
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-quality-addons-')), 'addons.json');
  fs.writeFileSync(file, JSON.stringify([{
    id: 'community.fixturequality', name: 'Fixture quality add-on',
    url: `http://127.0.0.1:${addonPort}/manifest.json`, enabled: true, priority: 10,
    provenance: { kind: 'manual' },
  }]));

  const hub = await bootHub({
    label: 'quality-tier-press',
    env: { ADDONS_FILE: file, ADDON_ALLOW_PRIVATE: '1', PLAY_DEBUG: '1', GATEWAY: 'off' },
  });
  const press = async (extra = {}) => {
    const answer = await hub.post('/app/v1/play', {
      identity: ID, type: 'movie', profile: {}, torrentClient: true, ...extra,
    });
    return answer;
  };
  const queueLine = () => (hub.log().split('\n')
    .filter((l) => l.includes('PLAY QUEUE') && l.includes('tt0000123')).pop() || '');
  // `seats: <addon>/<fileIdx>:<label> | link=? fits-under=? | langs=… , <next seat> …` — take each seat's
  // label and nothing after it, so an annotation never reads as a copy.
  const seatLabels = (line) => ((line.split('seats:')[1] || '').split(/,(?=\S)/)
    .map((seat) => (/:\s*(.*?)(?:\s*\|\s*(?:link|langs)=|$)/.exec(seat) || [])[1])
    .filter(Boolean).map((l) => l.trim()));

  // ---- 1. The sheet states band, grade and peers on every copy it lists. ----
  const meta = await hub.get('/app/v1/meta/' + encodeURIComponent(ID) + '?type=movie');
  assert.equal(meta.status, 200, 'the fixture title resolved: ' + JSON.stringify(meta.json).slice(0, 200));
  const rows = (meta.json.sources || []);
  if (process.env.QUALITY_TEST_DEBUG) {
    console.log('ROWS', JSON.stringify(rows, null, 1));
  }
  // Five copies offered, four listed: rules/size_cap.js removes the 28.4 GB remux against this profile's
  // own ceiling before any tier is considered. That is the ceiling speaking, not the tier code hiding a
  // print -- and the reason quality.offered can honestly omit a level this profile cannot receive.
  assert.equal(rows.length, 4, 'every copy under the profile ceiling is listed: got ' + rows.length);
  const byLabel = (needle) => rows.find((r) => String(r.label).includes(needle));
  assert.equal(byLabel('2160p').band, '2160p');
  assert.equal(byLabel('2160p').grade, 'bluray');
  assert.equal(byLabel('1080p').grade, 'cam', 'a camcorder print is named as one, not filed with the BluRays');
  assert.equal(byLabel('720p \u00b7 2.6 GB').grade, 'web');
  const big720 = rows.find((r) => /2\.6 GB/.test(String(r.label)));
  const small720 = rows.find((r) => /900 MB/.test(String(r.label)));
  assert.equal(big720.peers, 3000, 'the peer count the add-on stated travels with the row');
  assert.equal(small720.peers, 400);
  assert.deepEqual(rows.filter((r) => r.band === '720p').map((r) => r.label),
    [small720.label, big720.label], 'two copies at one level: fewer bytes first, then the bigger swarm');
  const qc = meta.json.qualityChoice;
  assert.ok(qc && Array.isArray(qc.offered) && qc.offered.length === 3,
    'the title reports the three levels its copies actually have: ' + JSON.stringify(qc));
  assert.deepEqual(qc.offered.map((t) => t.band), ['2160p', '1080p', '720p']);
  assert.equal(qc.auto, true, 'nothing pinned yet');
  ok('every listed copy carries band + grade + peers, and the title lists its offered levels');

  // ---- 2. Auto: the hub decides, and the answer says so. ----
  const auto = await press();
  assert.equal(queueLine().includes('seats:'), true, 'the press logged its seats: ' + queueLine());
  assert.ok(auto.json.quality && auto.json.quality.auto === true && auto.json.quality.current === null,
    'an unpinned press reports itself as automatic: ' + JSON.stringify(auto.json.quality));
  assert.ok(!/\bcam\b/i.test(auto.json.detail || ''), 'auto is not a verdict on grades, only an order');
  ok('an auto press states that it chose by itself');

  // ---- 3. Pinned to 720p: only 720p gets a seat, and the refusal names the other levels. ----
  const pinned = await press({ quality: '720p' });
  const line = queueLine();
  // One seat per row of the log line, each ending in its own "link=… fits-under=…" annotation; the copy is
  // named before that, as `<addon>/<fileIdx>:<label>`. So the labels are everything up to ` link=`.
  const labels = seatLabels(line);
  assert.ok(labels.length > 0, 'the pinned press seated something: ' + line);
  assert.ok(labels.every((l) => /720p/.test(l)),
    'every seat is inside the chosen level — no silent downgrade or upgrade: ' + labels.join(' | '));
  assert.equal(pinned.json.quality.current, '720p');
  assert.deepEqual(pinned.json.quality.offered.map((t) => t.band), ['2160p', '1080p', '720p']);
  assert.equal(pinned.json.quality.offered[2].count, 2,
    'and it counts the two copies this title really has at 720p');
  assert.ok(/900 MB/.test(seatLabels(queueLine())[0] || ''),
    'the first seat is the smaller file of the two: ' + seatLabels(queueLine()).join(' | '));
  // GATEWAY is off, so this press ends in the capability refusal; what matters here is that the refusal
  // speaks about the level it stayed inside — every copy it tried was a 720p one, and it names the other
  // levels the title offers instead of pretending there were none.
  assert.ok((pinned.json.tried || []).length > 0 && (pinned.json.tried || [])
    .every((t) => /720p/.test(t)), 'the walk only ever touched the chosen level: ' + JSON.stringify(pinned.json.tried));
  assert.ok((pinned.json.quality.offered || []).some((t) => t.band === '2160p' && t.count >= 1),
    'and it says what else exists to switch to: ' + JSON.stringify(pinned.json.quality.offered));
  ok('quality=720p seats 720p copies only and reports the other levels without touching them');

  // ---- 4. Remembered per title: a later press that says nothing about quality keeps the choice. ----
  const again = await press();
  assert.equal(again.json.quality.current, '720p', 'the pin survived a press that never mentioned it');
  const againSeats = seatLabels(queueLine());
  assert.ok(againSeats.length > 0 && againSeats.every((l) => /720p/.test(l)),
    'and it still decides the seats: ' + againSeats.join(' | '));
  ok('the level is stored against this title, so the next press honours it without being asked');

  // ---- 5. Spellings resolve to one ladder; a level with no copies under the ceiling is reported. ----
  const uhd = await press({ quality: '4k' });
  assert.equal(uhd.json.quality.current, '2160p', '"4k" and "uhd" are the same shelf as 2160p');
  const uhdSeats = seatLabels(queueLine());
  assert.ok(uhdSeats.length > 0 && uhdSeats.every((l) => /2160p/.test(l)),
    'and it seats 2160p copies: ' + uhdSeats.join(' | '));

  const bogus = await press({ quality: '480p' });
  assert.equal(bogus.json.quality.current, null, 'an unofferable level is not pretend-applied');
  assert.equal(bogus.json.quality.unavailable, '480p');
  const bogusSeats = seatLabels(queueLine());
  assert.ok(bogusSeats.length > 0, 'asking for a tier nobody uploaded leaves the real copies seatable');
  assert.ok(/PLAY TIER UNAVAILABLE/.test(hub.log()),
    'and the hub logs that the ask had no copies behind it');
  ok('a level this title lacks is answered honestly instead of quietly switching tiers');

  // ---- 6. `auto` releases the pin, and the grade order is visible in the sheet's own order. ----
  const cleared = await press({ quality: 'auto' });
  assert.equal(cleared.json.quality.current, null, 'auto clears the per-title choice');
  const free = (await hub.get('/app/v1/meta/' + encodeURIComponent(ID) + '?type=movie')).json;
  const order = (free.sources || []).filter((r) => r.band === '1080p' || r.band === '2160p')
    .map((r) => r.band + '/' + (r.grade || '?'));
  assert.ok(order.indexOf('2160p/bluray') < order.indexOf('1080p/cam'),
    'a BluRay outranks a CAM print of a smaller file, listed together: ' + order.join(' '));
  ok('quality=auto hands the ladder back, with the CAM still on the list and labelled');

  for (const stop of children) stop();
  await hub.close();
  finish('hub/test/quality-tier-press.mjs', group
    + ' groups passed — one press, one level, remembered per title, and nothing hidden or silently substituted.');
})().catch(async (e) => {
  for (const stop of children) { try { stop(); } catch {} }
  die(e);
});
