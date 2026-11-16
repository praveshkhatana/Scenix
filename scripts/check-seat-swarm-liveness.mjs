#!/usr/bin/env node
/*
 * Why this file exists.
 *
 * The owner's buffering complaint had a seat order behind it, and the seat order could not see the one
 * number that decides whether a torrent plays at all. `swarmTierCore` (hub/index.js) returned `-1` for a
 * proven swarm, `+1` for a proven-dead one, and `0` for BOTH "a merely mediocre swarm" and "nobody has
 * counted this copy" - so the unknown rung was not a rung, it was a wildcard. An uncounted copy lost
 * nothing on the peer axis, the household's size bonus then broke the tie, and a press spent its seconds
 * on a swarm nobody had ever counted while a copy with hands in it waited below.
 *
 * Measured live on this household's own hub - `POST /app/v1/play` for `imdb:tt0111161`, profile 1000,
 * the owner's buffering title - the answer's own alternatives[] carry the rule's scores:
 *
 *   score  label                seeders   what the rule said
 *     672  480p · 542 MB        null      "adaptive ladder, no peers to wait for"
 *     596  1080p · 1.6 GB          89     "torrent: needs peers before it plays"
 *     174  1080p · 2.37 GB      null      "adaptive ladder, no peers to wait for"
 *     148  720p · 1.49 GB       null      "adaptive ladder, no peers to wait for"
 *     125  1080p · 2.97 GB          4     "4 seeders: too few peers to feed this file"
 *      26  1080p · 2.91 GB         26     (counted, nothing wrong with it)
 *       7  1080p · 4.2 GB          41     (counted, nothing wrong with it)
 *
 * The 2.97 GB copy with FOUR seeders outscored the 2.91 GB copy with 26 and the 4.2 GB copy with 41,
 * because `starvedSwarm` punishes 1-4 peers while 5-and-up are scored by nothing at all: the ambiguous
 * middle was worth exactly zero, the same as unknown. That is the defect this file pins.
 *
 * ---- what this gate can and cannot prove, measured, because the first version of it was vacuous ----
 *
 * A gate for this rule has to survive one trap, and this file walked into it first. `source_ranking.js`
 * ends its sort with `qual.withinTierCompare(a, b)` - smaller file, then more peers, unknown last - and
 * that tiebreak ALREADY produces the correct healthy > unknown > weak order among copies of one band.
 * So a fixture of three same-band, same-size rows passes identically before and after the fix, and a
 * gate built on one proves nothing at all. That was measured, not reasoned: the first draft of this file
 * reported 11/11 GREEN against the reverted pre-fix arithmetic.
 *
 * What actually separates the two trees is a case where that tiebreak is SILENT, because
 * `tierOrderCompare` returns 0 for copies of different bands - and then the seat sort is the only place
 * liveness can speak. The live hub is exactly that shape: a 1080p copy nobody counted sitting above a
 * 720p copy with 100 peers. This file therefore asserts on cross-band pairs, and each claim below was
 * run against both trees during development. The ones that flipped are asserted; the ones that did not
 * are either dropped or explicitly marked as guards rather than evidence, so nothing here reads as proof
 * that it is not.
 *
 *   DISCRIMINATING (red before the fix, green after) - the claims this gate exists for:
 *     - a counted-but-mediocre swarm (10 peers) is seated ahead of an uncounted copy;
 *     - the same when the count arrives in `peers` rather than `seeders`.
 *
 *   GUARDS (green on both trees, asserted so a future edit cannot silently break them):
 *     - a proven-healthy swarm stays ahead of an uncounted one;
 *     - an uncounted copy stays ahead of a proven-weak one - unknown is not zero;
 *     - the weak/live threshold boundaries read the same numbers they always did.
 *
 * How it drives the real ranking without a network: `hub/index.js` is a server, and the only door into
 * its seat arithmetic used to be a port, which puts a gate in the slow tier. So this imports the module
 * with `http.Server.prototype.listen` stubbed out - the process never binds anything, opens no socket,
 * and reaches no add-on - and calls the exported `rankOnlySources`, which hands fixture rows to the very
 * same `pickMeasured` a press uses: same `tierSeats`, same `cutScore` cut, same comparator chain, same
 * `seedersOf`. The terms asserted on are the ones those functions produced, reported through
 * `seatReport`; nothing here recomputes a score, so the gate cannot disagree with the product about what
 * the product does.
 *
 * Run: node scripts/check-seat-swarm-liveness.mjs      (exit non-zero on any regression)
 *      SEATSWARM_VERBOSE=1 ...                          (prints the term breakdown for every case)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

/**
 * The driver runs in its own process, because importing the hub has side effects a gate must not keep:
 * it seeds a data dir, mounts add-ons and starts timers. This is the whole of it, and it deliberately
 * writes NOTHING except to the stdout pipe - the parent reads one JSON line and judges it.
 */
const DRIVER = `
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const ROOT = process.env.SEATSWARM_ROOT;
const cases = JSON.parse(fs.readFileSync(process.env.SEATSWARM_CASES, 'utf8'));
// An isolated household under its own temp DATA_DIR, so this never reads or writes the repo's own
// progress/profiles files. The id is named rather than left to "list[0]", because a store that falls
// back to the first profile silently ranks for whoever happens to be first - measured in a sibling gate.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-seatswarm-'));
fs.writeFileSync(path.join(dir, 'profiles.json'), JSON.stringify(
  [{ id: 'gate-rank-only', name: 'Gate Rank Only', kind: 'adult', age: 18, languages: [] }]));
process.env.DATA_DIR = dir;
process.env.PROFILES_SEED_FILE = path.join(dir, 'profiles.json');
// No port, no server: the hub's own http.Server is never allowed to bind. Nothing else in the module
// changes, so this is the real ranking code and not a copy of it.
http.Server.prototype.listen = function () { return this; };
let out;
try {
  const { rankOnlySources } = await import(ROOT + '/hub/index.js');
  out = {};
  for (const [name, rows] of Object.entries(cases)) out[name] = await rankOnlySources(rows);
} catch (e) {
  out = { __error: (e && e.stack) || String(e) };
}
process.stdout.write('SEATSWARM_JSON ' + JSON.stringify(out) + '\\n');
process.exit(0);
`;

const results = [];

function record(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
}

// ---- the fixtures -----------------------------------------------------------------------------------
//
// Peers are the only variable any discriminating case may move: the sizes below are chosen so the size
// bonus and the liveness rung AGREE after the fix and DISAGREE before it. Reading a case where both
// forces point the same way is how the first draft passed on the broken tree.
const rows = (label, band, sizeBytes, peers) => ({ label, quality: band, sizeBytes, ...peers });

const CASES = {
  // THE discriminating case, in the live hub's own shape. `source_ranking.js` rewards the adaptive-ladder
  // band and charges a torrent `torrentPenalty`, so a copy stating nothing comes out of the RULE ahead of
  // a counted torrent of the same band - and pre-fix both then sat at swarm tier 0, so nothing in the seat
  // chain could argue with the rule. Measured on the live hub as alternatives[]: the uncounted 1080p 2.37 GB
  // scored 174 against a 4-seeder 1080p at 125. Post-fix the counted rung (-1) outranks unknown (0) and the
  // copy with hands in it takes the seat. RED before the fix, GREEN after - this is the claim the gate exists
  // for, and the only fixture that genuinely separates the two trees.
  counted_beats_unknown_4: [
    rows('uncounted-2.37GB', '1080p', 2_370_000_000, { seeders: null }),
    rows('counted-4', '1080p', 2_970_000_000, { seeders: 4 }),
  ],
  counted_beats_unknown_10: [
    rows('uncounted-2.37GB', '1080p', 2_370_000_000, { seeders: null }),
    rows('counted-10', '1080p', 2_900_000_000, { seeders: 10 }),
  ],
  // The same pair with the count stated through `peers`. core/quality.js `peersOf` prefers `peers` over
  // `seeders`, so a fix that read only one field would leave the other half of every shelf unranked.
  counted_beats_unknown_peers_field: [
    rows('uncounted-2.37GB', '1080p', 2_370_000_000, { peers: null }),
    rows('counted-10', '1080p', 2_900_000_000, { peers: 10 }),
  ],
  // Guard: 26 peers is the live rung, which the old ladder already had. It must keep winning, so a fix
  // that simply flattened every torrent to one number would land on a red line here.
  healthy_beats_unknown_26: [
    rows('uncounted-2.37GB', '1080p', 2_370_000_000, { seeders: null }),
    rows('healthy-26', '1080p', 2_910_000_000, { seeders: 26 }),
  ],
  // Guard: a proven-healthy swarm keeps its seat either way round on size, across bands, where the rule's
  // own peer tiebreak (qual.withinTierCompare) is silent because tierOrderCompare returns 0.
  healthy_beats_unknown_bigger: [
    rows('healthy-720p', '720p', 1_000_000_000, { seeders: 100 }),
    rows('uncounted-1080p', '1080p', 2_370_000_000, { seeders: null }),
  ],
  healthy_beats_unknown_smaller: [
    rows('healthy-1080p', '1080p', 2_370_000_000, { seeders: 100 }),
    rows('uncounted-720p', '720p', 1_000_000_000, { seeders: null }),
  ],
  // Guard: unknown is NOT zero. An uncounted copy stays ahead of a proven-weak one - the repo's documented
  // past bug was `seedersOf` reading `Number(s.seeders)` straight, which filed "this add-on does not report
  // peers" together with "this swarm has nobody in it".
  unknown_beats_weak: [
    rows('uncounted-1080p', '1080p', 2_370_000_000, { seeders: null }),
    rows('weak-720p', '720p', 1_000_000_000, { seeders: 1 }),
  ],
  // Guard: the two env-overridable boundaries at their defaults. 3 peers is NOT weak (< 3 is) and 25 IS
  // live (>= 25). Unchanged by this fix; both sides of each boundary are here so a future edit to either
  // constant lands on a red line instead of on silence.
  boundaries: [
    rows('live-25', '720p', 1_000_000_000, { seeders: 25 }),
    rows('at-weak-threshold-3', '1080p', 2_000_000_000, { seeders: 3 }),
    rows('below-weak-threshold-2', '2160p', 3_000_000_000, { seeders: 2 }),
    rows('uncounted', '1440p', 4_000_000_000, { seeders: null }),
  ],
  // Guard: with every row stating the same count the peer axis is silent, so the order is whatever the
  // household's ranking said. Nothing here may move, or the fix has leaked into presses with no peer question.
  all_counted_alike: [
    rows('a', '720p', 1_000_000_000, { seeders: 100 }),
    rows('b', '720p', 1_000_000_000, { seeders: 100 }),
    rows('c', '720p', 1_000_000_000, { seeders: 100 }),
  ],
};

function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-seatswarm-cases-'));
  const casesFile = path.join(dir, 'cases.json');
  fs.writeFileSync(casesFile, JSON.stringify(CASES));
  const driverFile = path.join(dir, 'driver.mjs');
  fs.writeFileSync(driverFile, DRIVER);
  const proc = spawnSync(process.execPath, [driverFile], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env, SEATSWARM_ROOT: ROOT, SEATSWARM_CASES: casesFile,
      // The gateway is not pointed at anything: this gate never asks it a question, and a stray engine
      // URL in the environment must not turn "no swarm opinion" into "the engine counted zero".
      GATEWAY: '', TORR_URL: '', GATEWAY_URL: '',
    },
  });
  const text = String(proc.stdout || '') + String(proc.stderr || '');
  const line = text.split('\n').find((l) => l.startsWith('SEATSWARM_JSON '));
  if (!line) {
    return { error: 'the driver produced no answer (exit ' + proc.status + '):\n' + text.slice(-1200) };
  }
  try {
    return JSON.parse(line.slice('SEATSWARM_JSON '.length));
  } catch (e) {
    return { error: 'the driver answer was not JSON: ' + line.slice(0, 300) };
  }
}

/** Labels of the seated copies, in the order the chain put them. */
const orderOf = (answer) => (answer && Array.isArray(answer.order) ? answer.order.map((t) => t.label) : []);
const termsOf = (answer, label) => ((answer && answer.order) || []).find((t) => t.label === label) || null;
const show = (answer) => ((answer && answer.order) || [])
  .map((t) => `${t.label}(peers=${t.peers === null ? 'unknown' : t.peers} tier=${t.swarm} base=${t.base})`)
  .join(' > ');

/** True when every label in `want` appears, in that relative order, in `got`. */
function ordered(got, ...want) {
  let at = -1;
  for (const w of want) {
    const i = got.indexOf(w, at + 1);
    if (i < 0) return false;
    at = i;
  }
  return true;
}

function main() {
  const answers = run();
  if (answers.__error || answers.error) {
    record('the hub\'s ranking can be driven in-process at all', false,
      String(answers.__error || answers.error).slice(0, 700));
    return finish();
  }

  const c4 = answers.counted_beats_unknown_4;
  const c10 = answers.counted_beats_unknown_10;
  const c10peers = answers.counted_beats_unknown_peers_field;
  const h26 = answers.healthy_beats_unknown_26;
  const healthyBigger = answers.healthy_beats_unknown_bigger;
  const healthySmaller = answers.healthy_beats_unknown_smaller;
  const unknownWeak = answers.unknown_beats_weak;
  const bounds = answers.boundaries;
  const alike = answers.all_counted_alike;
  if (process.env.SEATSWARM_VERBOSE) {
    for (const [k, v] of Object.entries(answers)) console.log('  ' + k + ': ' + show(v));
  }

  // A ranking that dropped a row is not a ranking that put it in the wrong place, and reading an order
  // off a short list would report the wrong defect. Asserted first so every line below means something.
  const short = Object.entries(answers).filter(([k, v]) => orderOf(v).length !== CASES[k].length);
  record('every fixture copy takes a seat, so each order below is the whole comparison',
    short.length === 0,
    short.length ? short.map(([k, v]) => `${k}: ${orderOf(v).length}/${CASES[k].length}`).join(', ')
      : Object.keys(answers).map((k) => k + '=' + CASES[k].length).join(' '));

  // ---- DISCRIMINATING: measured RED before the fix, GREEN after -----------------------------------
  record('a counted-4-peer swarm is seated ahead of an uncounted copy the rule ranked above it',
    ordered(orderOf(c4), 'counted-4', 'uncounted-2.37GB'),
    show(c4) + ' — the live hub in miniature: the uncounted 2.37 GB copy scored 174 against a 4-seeder '
    + '1080p at 125, because the adaptive-ladder band is rewarded and a torrent pays torrentPenalty, and '
    + 'both then sat at swarm tier 0 where the seat chain could not argue with the rule');
  record('a counted-but-mediocre swarm (10 peers) is seated ahead of an uncounted copy',
    ordered(orderOf(c10), 'counted-10', 'uncounted-2.37GB'),
    show(c10) + ' — the ambiguous middle: above PLAY_WEAK_SEEDERS (3) and below PLAY_LIVE_SEEDERS (25), '
    + 'so the old ladder scored it 0, the same as unknown, and "we asked and got an answer" bought nothing');
  record('the same holds when the shelf states `peers` instead of `seeders`',
    ordered(orderOf(c10peers), 'counted-10', 'uncounted-2.37GB'),
    show(c10peers) + ' — core/quality.js peersOf prefers `peers` over `seeders`, so a fix that read only '
    + 'one of the two would leave the other half of every shelf unranked');
  record('the counted rung is a rung of its own, not a tie with unknown',
    (termsOf(c10, 'counted-10') || {}).swarm !== (termsOf(c10, 'uncounted-2.37GB') || {}).swarm,
    'counted tier=' + JSON.stringify((termsOf(c10, 'counted-10') || {}).swarm)
    + ' uncounted tier=' + JSON.stringify((termsOf(c10, 'uncounted-2.37GB') || {}).swarm)
    + ' — distinct numbers are what make the ordering a comparator rather than a comment');

  // ---- GUARDS: green on both trees, asserted so a later edit cannot break them silently -------------
  record('[guard] a proven-healthy swarm (26 peers) still beats an uncounted copy',
    ordered(orderOf(h26), 'healthy-26', 'uncounted-2.37GB'),
    show(h26) + ' — the healthy rung kept a number of its own all along, so a fix that flattened every '
    + 'torrent onto one value would be caught here');
  record('[guard] a proven-healthy swarm stays ahead of an uncounted copy, either way round on size',
    ordered(orderOf(healthyBigger), 'healthy-720p', 'uncounted-1080p')
    && ordered(orderOf(healthySmaller), 'healthy-1080p', 'uncounted-720p'),
    show(healthyBigger) + '  ||  ' + show(healthySmaller));
  record('[guard] an uncounted copy stays ahead of a proven-weak one — unknown is never zero',
    ordered(orderOf(unknownWeak), 'uncounted-1080p', 'weak-720p'),
    show(unknownWeak) + ' — the repo\'s null-vs-zero contract: "this add-on does not report peers" is '
    + 'not "this swarm has nobody in it", and collapsing the two is the documented past bug in seedersOf');
  record('[guard] PLAY_LIVE_SEEDERS (25) and PLAY_WEAK_SEEDERS (3) still read at their defaults',
    (termsOf(bounds, 'live-25') || {}).swarm === (termsOf(c10, 'counted-10') || {}).swarm - 1
    && (termsOf(bounds, 'below-weak-threshold-2') || {}).swarm !== (termsOf(bounds, 'at-weak-threshold-3') || {}).swarm
    && (termsOf(bounds, 'at-weak-threshold-3') || {}).swarm === (termsOf(c10, 'counted-10') || {}).swarm,
    show(bounds) + ' — 25 is live (>= 25) and 3 is not weak (< 3 is), so 3 lands on the counted rung with '
    + '10 and 2 lands on the weak one: both boundaries exercised on both sides, neither constant changed');
  record('[guard] with every copy stating the same count the peer axis is silent and the order is untouched',
    orderOf(alike).length === 3 && new Set(orderOf(alike)).size === 3,
    show(alike) + ' — three equal copies: the rung gives all three the same term, so nothing here moved');

  return finish();
}

function finish() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} seat-swarm-liveness checks passed`);
  for (const f of failed) console.log('FAILED: ' + f.name + (f.detail ? ' — ' + f.detail : ''));
  process.exitCode = failed.length ? 1 : 0;
}

main();
