#!/usr/bin/env node
/*
 * hub/test/quality-grade.mjs — does one release name mean one thing everywhere in this hub?
 *
 * The owner asked to choose quality knowingly: "all source must be there with proper peer counts + media
 * resolution", "in some cases media also marked as SDRip, DVD, CAM, etc. it defines the video quality".
 * That is only possible if `Titan VII - S01E04 1080p WEB-DL` and `Titan VII (2019) CAM` produce different,
 * explainable facts on the row — and if the app's private `qualityScore(label)`
 * (app/src/main/java/com/scenix/tv/PlayerActivity.kt:2064) stops being a second opinion.
 *
 *   node hub/test/quality-grade.mjs
 *
 * What it would catch: a grade word matching inside an ordinary title word (`CAMPUS` read as CAM, `LOTS`
 * read as TS), a container extension `.ts` filed as a TeleSync, a size claim surviving a probe that says
 * otherwise, an unstated grade turning into a made-up one, an unknown swarm count becoming 0 (the bug that
 * seated nine live copies behind dead ones), and a manual-quality menu that offers a tier this title has
 * no copy in.
 *
 * Everything here is offline: release names, a probed frame height, and rows built by hand. No hub boot,
 * no network, no television.
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const q = require('../core/quality.js');

let n = 0;
const ok = (label) => { n += 1; console.log('  ok  ' + label); };

// ---- 1. the ladder of grades the owner named ------------------------------------------------------
const GRADE_FIXTURES = [
  // [release name, expected grade key, expected grade rank, expected band]
  ['Titan VII (2024) CAM 480p x264', 'cam', 1, '480p'],
  ['Titan.VII.2021.TS.720p.x264-GRP', 'ts', 2, '720p'],
  ['Titan.VII.2015.DVDSCR.XviD-SPACE', 'screener', 3, null],
  ['Titan VII 2015 Screener XviD', 'screener', 3, null],
  ['Titan.VII.2010.DVDRip.XviD-DMT', 'dvd', 4, null],
  ['Some.Show.S01E05.1080p.HDTV.x264-KILLERS', 'dvd', 4, '1080p'],
  ['Titan.VII.2024.720p.WEB-DL.Hindi.AAC2.0.H.264', 'web', 5, '720p'],
  ['Titan VII (2020) [2160p] [NF WEBRip] [5.1]', 'web', 5, '2160p'],
  ['Titan.VII.2020.1440p.WEBRip.x265', 'web', 5, '1440p'],
  ['Titan.VII.2023.2160p.BluRay.x265-Hi10P', 'bluray', 6, '2160p'],
  ['Titan VII 4K UHD REMUX', 'bluray', 6, '2160p'],
  ['Titan.VII.2019.1080p.BDRip.DTS.HD-FOG', 'bluray', 6, '1080p'],
];
for (const [name, grade, rank, band] of GRADE_FIXTURES) {
  const g = q.gradeOf(name);
  assert.ok(g, 'expected a grade for: ' + name);
  assert.equal(g.grade, grade, name + ' -> ' + g.grade + ', wanted ' + grade);
  assert.equal(g.gradeRank, rank, name + ' rank');
  assert.equal(q.bandOf(name), band, name + ' -> band ' + q.bandOf(name));
}
ok(GRADE_FIXTURES.length + ' release names graded CAM → TS → SCREENER → DVD → WEB → BluRay, bands read too');

// ---- 2. the words that must NOT be read as a grade -----------------------------------------------
for (const [innocent, band] of [
  ['CAMPUS 2019 1080p', '1080p'],        // CAM inside CAMPUS
  ['The SCREAMING 720p x264', '720p'],   // SCREAM is not a SCREENER
  ['LOTS OF LOVE 1080p', '1080p'],      // TS inside LOTS
  ['Titan VII - Direct MP4', null],      // an aggregator row that says nothing at all
  ['Movie.2020.PROPER.REPACK.x264', null],
]) {
  const g = q.gradeOf(innocent);
  assert.equal(g, null, innocent + ' was graded ' + (g && g.grade) + '; it states no grade');
  assert.equal(q.bandOf(innocent), band, innocent + ' band');
}
// A container extension is not a TeleSync. This one is worth its own line because both spellings appear
// in real filenames and only the separator differs.
assert.equal(q.gradeOf('titan.vii.2024.720p.ts'), null, 'a .ts filename is a container, not a grade');
assert.equal(q.gradeOf('titan.vii.2024.TS.720p').grade, 'ts', 'a TS token mid-name still counts');
ok('CAM/TS/SCREENER do not fire inside CAMPUS, SCREAMING, LOTS, or a .ts container');

// ---- 3. what the file says beats what the name promises ------------------------------------------
const lying = { label: 'Titan VII 1080p BluRay', quality: '1080p' };
const fromName = q.describe(lying);
assert.equal(fromName.band, '1080p');
assert.equal(fromName.bandFrom, 'addon');
assert.equal(fromName.resolution, '1080P'); // the shape every client already renders
assert.equal(fromName.grade, 'bluray');
const probed = q.describe({ label: 'Titan VII 1080p BluRay', quality: '1080p' }, 720);
assert.equal(probed.band, '720p', 'a file that draws 720 lines is 720p whatever its name says');
assert.equal(probed.bandFrom, 'probe');
assert.equal(probed.grade, 'bluray', 'the probe corrects the size, not the grade');
// The name alone, with no addon field, still counts: torrentio rows carry the release name in `filename`.
assert.equal(q.describe({ filename: 'Titan.VII.2024.CAM.480p.x264' }).grade, 'cam');
assert.equal(q.describe({ magnet: 'magnet:?xt=urn:btih:' + 'a'.repeat(40)
  + '&dn=Titan.VII.2019.2160p.WEB-DL.mkv' }).band, '2160p');
ok('size trust order is probe → addon field → release name; grade read from filename and magnet dn');

// ---- 4. unknown stays unknown --------------------------------------------------------------------
const mute = q.describe({ label: 'Titan VII - Direct MP4' });
assert.equal(mute.band, null);
assert.equal(mute.grade, null);
assert.equal(mute.gradeRank, null);
assert.equal(mute.resolution, null);
assert.equal(q.rankOf(null), 0);
assert.equal(q.peersOf({ seeders: null }), null, 'an addon that states nothing has not counted a swarm');
assert.equal(q.peersOf({}), null);
assert.equal(q.peersOf({ peers: 0, seeders: null }), 0, 'a counted zero is a real zero');
assert.equal(q.peersOf({ peers: null, seeders: 3340 }), 3340);
ok('no grade, no band, and no peer count invented where none exists');

// ---- 5. the manual switch menu is built from what exists -----------------------------------------
const rows = [
  { quality: '2160p', kind: 'torrent' },
  { quality: '1080p', kind: 'torrent' },
  { quality: '1080p', kind: 'torrent' },
  { quality: '720p', kind: 'adaptive' },
  { label: 'unlabelled ladder', kind: 'adaptive' },          // unstated: no tier of its own
  { label: 'watch on Prime', link: true, quality: '1080p' }, // a page, not a picture
];
const tiers = q.tiersOffered(rows);
assert.deepEqual(tiers.map((t) => t.band), ['2160p', '1080p', '720p'], JSON.stringify(tiers));
assert.equal(tiers[1].count, 2, 'both 1080p copies counted, so the row can say how many');
assert.equal(tiers[0].name, '4K', 'what the sheet prints for 2160p');
assert.equal(q.tiersOffered([]).length, 0);
ok('tiersOffered lists only bands this title actually has, best-first, pages and blanks excluded');

// ---- 6. inside one tier: smaller file first, then more peers -------------------------------------
const a = { sizeBytes: 3.9e9, seeders: 12 };
const b = { sizeBytes: 1.4e9, seeders: 4 };
const c = { sizeBytes: 1.4e9, seeders: 900 };
const unknownSize = { seeders: 5000 };
const unknownPeers = { sizeBytes: 1.0e9, seeders: null };
assert.ok(q.withinTierCompare(b, a) < 0, 'smaller file first');
assert.ok(q.withinTierCompare(c, b) < 0, 'equal size: more peers first');
assert.ok(q.withinTierCompare(unknownSize, a) > 0, 'a copy with no stated size does not win on size');
assert.ok(q.withinTierCompare(unknownPeers, { sizeBytes: 1.0e9, seeders: 3 }) > 0,
  'an uncounted swarm is not a busy swarm');
assert.equal(q.withinTierCompare(a, a), 0);
// The ordering the owner asked for, end to end, on rows of one band.
const sameTier = [a, b, c].slice().sort(q.withinTierCompare).map((s) => s.seeders);
assert.deepEqual(sameTier, [900, 4, 12], '1.4 GB with 900 peers, then 1.4 GB with 4, then 3.9 GB');
// Same-tier order first…
// …but only inside one tier. Read across levels, "smaller first" hands a roomy link the 120 MB 480p copy
// instead of the 1080p one — which is how scripts/check-client-torrent-handoff.mjs went 21/22.
const sharp = { band: '1080p', sizeBytes: 2.68e9, seeders: 40 };
const small = { band: '480p', sizeBytes: 1.2e8, seeders: 40 };
assert.equal(q.tierOrderCompare(small, sharp), 0, 'across tiers this comparator holds its peace');
assert.ok(q.withinTierCompare(small, sharp) < 0, 'the raw size rule would not have');
const mixed = [sharp, small].slice().sort(q.tierOrderCompare).map((x) => x.band);
assert.deepEqual(mixed, ['1080p', '480p'], 'a sort that starts best-first stays best-first across bands');
ok('same-tier order is size ascending, then peers descending, unknowns last — and silent across tiers');

// ---- 7. which identity a picture choice belongs to ----------------------------------------------
// A series press addresses an episode (`imdb:tt123:01:05`); a level someone pinned for a show they are
// binge-watching is the show's choice, and the detail page (which opens as `imdb:tt123`) has to see the
// same pin or the sheet contradicts the next press.
assert.equal(q.titleKey('imdb:tt123:01:05'), 'imdb:tt123', 'a series address becomes its show');
assert.equal(q.titleKey('imdb:tt123'), 'imdb:tt123', 'a movie stays itself');
assert.equal(q.titleKey('tvdb:98765:2:14'), 'tvdb:98765', 'provider prefixes are not mistaken for episodes');
assert.equal(q.titleKey('local:bluey-s02e31-mkv'), 'local:bluey-s02e31-mkv',
  'an id with no episode pair is untouched');
ok('the picture pin keys on the title, not on one file inside it');

console.log('\nhub/test/quality-grade.mjs: ' + n + ' groups passed — one parser, grades and bands '
  + 'separate, unknown never becomes zero.');
