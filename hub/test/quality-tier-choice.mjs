#!/usr/bin/env node
/*
 * hub/test/quality-tier-choice.mjs — does the ranking rule honour the picture level a viewer picked?
 *
 * The owner's words: "when I feel that there is more buffering then allow me to change video resolution
 * from 'auto' to my choice for that particular title", and separately "all source must be there with proper
 * peer counts + media resolution" plus "in some cases media also marked as SDRip, DVD, CAM, etc. it defines
 * the video quality". Those three are one ranking problem, and it lives in rules/source_ranking.js — not in
 * the app's private `qualityScore(label)`, which used to be a second opinion nobody could test.
 *
 *   node hub/test/quality-tier-choice.mjs
 *
 * What it would catch: an explicit 720p choice losing to a bigger 1080p copy (the control would feel
 * broken — the hub "took" the choice and then ignored it), a CAM print ranked among the BluRays, a copy
 * hidden from the sheet instead of ranked last, and same-tier ties decided by nothing at all.
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ranking = require(path.join('..', 'rules', 'source_ranking.js'));
const qual = require(path.join('..', 'core', 'quality.js'));

// An empty allow-list means "this household constrains nothing", so the language weights — the biggest
// numbers in the table — stay out of the way of what is actually being asserted here.
const PROFILE = { id: 'tier-test', prefs: { quality: '1080p' }, rules: { 'language-allowlist': { allow: [] } } };

// A household whose language opinion is switched on, for the one group that has to test against it.
function rankWith(sources, profile, qualityTier) {
  const item = {
    identity: 'imdb:tt0000001', title: 'Test Film', type: 'movie', durationMs: 5400e3,
    sources: sources.map((src) => ({ kind: 'torrent', ...src })),
  };
  return ranking.apply(item, { profile, qualityTier }).then(() => item.sources);
}

function rank(sources, ctxExtra = {}) {
  const item = {
    identity: 'imdb:tt0000001', title: 'Test Film', type: 'movie', durationMs: 5400e3,
    sources: sources.map((s) => ({ kind: 'torrent', ...s })),
  };
  const ctx = { profile: PROFILE, qualityTier: null, ...ctxExtra };
  return ranking.apply(item, ctx).then(() => item.sources);
}
const names = (rows) => rows.map((r) => r.label);

let group = 0;
function ok(msg) { group++; console.log('  ok  ' + msg); }

(async () => {
  // 1. An explicit tier wins over a bigger, better-ranked copy of another tier.
  {
    const rows = await rank([
      { id: 'a', label: '1080p BluRay 8.2 GB', quality: '1080p', band: '1080p', grade: 'bluray', gradeName: 'BluRay', gradeRank: qual.gradeOf('BluRay').gradeRank, sizeBytes: 8.2e9, seeders: 40 },
      { id: 'b', label: '720p WEB-DL 2.6 GB', quality: '720p', band: '720p', grade: 'web', gradeName: 'WEB', gradeRank: qual.gradeOf('WEB-DL').gradeRank, sizeBytes: 2.6e9, seeders: 900 },
    ], { qualityTier: '720p' });
    assert.equal(rows[0].id, 'b', 'the chosen level must lead even against a sharper copy');
    assert.ok(rows[0].why.some((w) => /the level you chose/.test(w)), 'and it must say so out loud');
    assert.ok(rows.some((w) => w.id === 'a'), 'the other tier is still listed, never hidden');
    assert.ok(rows.find((w) => w.id === 'a').why.some((x) => /not the 720p you chose/.test(x)));
    ok('an explicit 720p outranks a sharper 1080p copy and both stay on the sheet');
  }

  // 2. PINNED TIER OUTRANKS LANGUAGE PREFERENCE — PENDING OWNER DECISION (asked by lead 23:52).
  // The owner said "honoured absolutely… no silent downgrade, ever", which reads as picture first; they
  // also asked for their own preferred language, and this fixture is the case where the two cannot both
  // be served. Both halves are asserted so the decision is visible from either side: without a pin the
  // Hindi copy leads on language (+audioFirst 900), with a pin the chosen level leads (tierPick 2000).
  // If the owner reverses it, only the weight changes — the `quality` contract does not move.
  {
    const hindiHousehold = Object.assign({}, PROFILE, {
      prefs: Object.assign({}, PROFILE.prefs, { audioLanguages: ['hin', 'eng'] }),
    });
    const pair = () => ([
      { id: 'hi', label: '1080p Hindi', quality: '1080p', band: '1080p', sizeBytes: 6e9, seeders: 50,
        audioTracks: [{ language: 'hin' }], langsStated: true },
      { id: 'en', label: '720p English', quality: '720p', band: '720p', sizeBytes: 2e9, seeders: 60,
        audioTracks: [{ language: 'eng' }], langsStated: true },
    ]);
    // (rank() above fixes one profile for every group; this group needs a household that actually has an
    // opinion, so it calls the rule directly with its own profile.)
    const free = await rankWith(pair(), hindiHousehold, null);
    assert.equal(free[0].id, 'hi', 'with no pin, this household gets the Hindi copy first');
    assert.ok(free[0].why.some((w) => /audio: Hindi stated/.test(w)),
      'and the language term is really what decided it: ' + JSON.stringify(free[0].why));
    const pinned = await rankWith(pair(), hindiHousehold, '720p');
    assert.equal(pinned[0].id, 'en',
      'a pinned level beats a language match that lives at another level — the tradeoff, not an accident');
    ok('pinned tier outranks language preference (pending owner decision)');
  }

  // 3. Grades: the low print goes last, labelled, and stays in the list.
  {
    const rows = await rank([
      { id: 'cam', label: '1080p CAM 1.4 GB', quality: '1080p', band: '1080p', grade: 'cam', gradeName: 'CAM', gradeRank: 1, sizeBytes: 1.4e9, seeders: 400 },
      { id: 'bd', label: '1080p BluRay 1.6 GB', quality: '1080p', band: '1080p', grade: 'bluray', gradeName: 'BluRay', gradeRank: 6, sizeBytes: 1.6e9, seeders: 120 },
      { id: 'dv', label: '1080p DVDSCR 1.5 GB', quality: '1080p', band: '1080p', grade: 'screener', gradeName: 'DVDSCR', gradeRank: 3, sizeBytes: 1.5e9, seeders: 30 },
    ]);
    assert.deepEqual(names(rows), ['1080p BluRay 1.6 GB', '1080p DVDSCR 1.5 GB', '1080p CAM 1.4 GB'],
      'one tier, three prints: best print first even though the CAM file is smaller');
    assert.equal(rows.length, 3, 'nothing hidden for being a camcorder copy');
    assert.ok(rows[2].why.some((w) => /CAM source/.test(w)), 'and the last one says what it is');
    ok('CAM/SCREENER/BluRay rank apart inside one band, all three still offered');
  }

  // 4. Inside one tier and one grade: smaller file first, then the healthier swarm. Unknowns sort last,
  // never "free" (no size) and never zero (no peers).
  {
    const rows = await rank([
      // Both swarms comfortably above the starve line (STARVED_SEEDERS), so liveness does not decide this
      // one and only the file's weight does. A thin swarm still outranks a small file — that is the
      // existing rule, and this tiebreak sits underneath it, not over it.
      { id: 'big', label: '1080p A', quality: '1080p', band: '1080p', sizeBytes: 3.9e9, seeders: 412 },
      { id: 'small', label: '1080p B', quality: '1080p', band: '1080p', sizeBytes: 9e8, seeders: 404 },
      { id: 'unknown', label: '1080p C', quality: '1080p', band: '1080p' },
    ]);
    assert.deepEqual(names(rows), ['1080p B', '1080p A', '1080p C']);
    const peers = await rank([
      { id: 'few', label: '1080p few', quality: '1080p', band: '1080p', sizeBytes: 1.4e9, seeders: 40 },
      { id: 'many', label: '1080p many', quality: '1080p', band: '1080p', sizeBytes: 1.4e9, seeders: 300 },
    ]);
    assert.equal(peers[0].id, 'many', 'equal files: the swarm with more hands plays first');
    ok('same-tier order is size ascending, then peers descending, unknowns last');
  }

  // 5. No choice pinned: the profile ceiling still decides, and `auto` on the sheet is the same as none.
  // Equal file sizes here on purpose — with a small 720p against a big 1080p the size term legitimately
  // wins (it always has), and this group is about the ladder, not about that tradeoff.
  {
    const rows = await rank([
      { id: 'lo', label: '720p', quality: '720p', band: '720p', sizeBytes: 3e9, seeders: 800 },
      { id: 'hi', label: '1080p', quality: '1080p', band: '1080p', sizeBytes: 3e9, seeders: 800 },
    ]);
    assert.equal(rows[0].id, 'hi', 'the profile asked for 1080p and auto does not contradict it');
    const auto = await rank([
      { id: 'lo', label: '720p', quality: '720p', band: '720p', sizeBytes: 3e9, seeders: 800 },
      { id: 'hi', label: '1080p', quality: '1080p', band: '1080p', sizeBytes: 3e9, seeders: 800 },
    ], { qualityTier: 'auto' });
    assert.equal(auto[0].id, 'hi', '"auto" is not a tier');
    ok('auto leaves the household ladder in charge');
  }

  // 6. A band a name stated and a probe contradicted: the file wins, and the rule sees one band.
  {
    const rows = await rank([
      { id: 'liar', label: 'Movie 1080p BluRay', quality: '1080p', heightPx: 576, sizeBytes: 1.2e9, seeders: 500 },
    ], { qualityTier: '576p' });
    const d = qual.describe(rows[0], rows[0].heightPx);
    assert.equal(d.band, '576p');
    assert.equal(d.bandFrom, 'probe', 'the measured picture overrules what the uploader typed');
    ok('a mislabelled row is graded by its file, so the tier filter cannot be fooled by a name');
  }

  console.log('\nhub/test/quality-tier-choice.mjs: ' + group
    + ' groups passed — the chosen level is honoured, every copy stays listed, and a print grade is visible.');
})().catch((e) => { console.error(e); process.exit(1); });
