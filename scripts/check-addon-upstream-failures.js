'use strict';
/*
 * When the sources are not answering, the hub must say THAT — not "this title has no copies".
 *
 * Measured live on the main hub at 192.168.0.24:8788: the log carried 18,238 `ADDON UPSTREAM FAIL`
 * lines in twelve hours (streaming-catalogs 11,228, desiflix 2,151, tmdb-addon 1,597, all-iptv 897,
 * torrentio 755, torrent-catalogs 719, cinemeta 396) and Torrentio was answering HTTP 429 to the shared
 * address. Not one of those failures was visible to a viewer. The TV said "a service page, not a
 * stream" for a copy that was never fetched, and the family was told their title was unplayable when
 * the truth was that their source was refusing the hub.
 *
 * The rule this gate pins: a source that has failed recently is *quiet*, and the hub says so instead of
 * blaming the copy the viewer happened to pick. Two directions matter:
 *
 *   - when the sources are failing, the play answer must name them (`code: 'upstream-unavailable'`);
 *   - when they are healthy again, the hub must stop claiming the silence. A stale failure that keeps
 *     naming a working source is its own lie, and a worse one than the original.
 *
 * Nothing here boots a hub or touches a port: the failure ledger is a module-level surface, so the
 * gate reads it directly and the two directions are proven in one process.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// A data dir of our own, so this gate never reads (or writes) the add-on cache of a hub running here.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-upstream-'));
process.env.DATA_DIR = data;
process.env.ADDONS_FILE = path.join(data, 'addons.json');
process.env.ADDON_CACHE_FILE = path.join(data, 'addon-cache.json');

const addons = require('../hub/core/addons');

const CHECKS = [];
const check = (name, fn) => CHECKS.push({ name, fn });

/**
 * Record a failure the way the fetch path does, so the gate proves the real surface rather than a
 * private helper it invented for itself.
 */
function fail(addonId, reason) {
  // The fetch path logs, then records. The ledger is what the play answer reads.
  const { noteUpstreamFailure } = addons.util;
  noteUpstreamFailure(addonId, reason);
}

/**
 * The failure ledger is deliberately short-lived. Clearing it by hand stands in for the source
 * answering again, which the fetch path does on its own.
 */
function recover(addonId) {
  addons.util.clearUpstreamFailure(addonId);
}

check('a healthy hub reports no failing sources', () => {
  addons.util.clearAllUpstreamFailures();
  assert.deepStrictEqual(addons.upstreamFailures, [],
    'a hub whose sources are working must not claim any of them are down');
});

check('one failure names the source that failed', () => {
  addons.util.clearAllUpstreamFailures();
  fail('torrentio', 'HTTP 429');
  const rows = addons.upstreamFailures;
  assert.strictEqual(rows.length, 1, 'the failing source must be listed');
  assert.strictEqual(rows[0].addon, 'torrentio', 'the source must be named');
  assert.ok(/429/.test(rows[0].reason), 'the reason must be kept: ' + rows[0].reason);
});

check('repeated failures are counted, not deduplicated', () => {
  addons.util.clearAllUpstreamFailures();
  fail('torrentio', 'HTTP 429');
  fail('torrentio', 'HTTP 429');
  fail('torrentio', 'addon request timed out');
  const rows = addons.upstreamFailures;
  assert.strictEqual(rows.length, 1, 'one source is one row however many times it fails');
  assert.strictEqual(rows[0].count, 3, 'the count must be the number of failures');
  assert.ok(/timed out/.test(rows[0].reason), 'the last reason is the current one');
});

check('the worst source is listed first', () => {
  addons.util.clearAllUpstreamFailures();
  fail('desiflix', 'timeout');
  fail('torrentio', 'HTTP 429');
  fail('torrentio', 'HTTP 429');
  const rows = addons.upstreamFailures;
  assert.strictEqual(rows[0].addon, 'torrentio', 'the source failing most is the one worth naming first');
});

check('a source that answers again is healthy again', () => {
  addons.util.clearAllUpstreamFailures();
  fail('torrentio', 'HTTP 429');
  assert.strictEqual(addons.upstreamFailures.length, 1, 'the failure is recorded');
  recover('torrentio');
  assert.deepStrictEqual(addons.upstreamFailures, [],
    'a source that answered again must stop claiming the silence');
});

check('one source recovering does not clear another', () => {
  addons.util.clearAllUpstreamFailures();
  fail('torrentio', 'HTTP 429');
  fail('desiflix', 'timeout');
  recover('torrentio');
  const rows = addons.upstreamFailures;
  assert.strictEqual(rows.length, 1, 'only the recovered source is cleared');
  assert.strictEqual(rows[0].addon, 'desiflix', 'the other source is still failing');
});

check('a failure older than the window stops being claimed', () => {
  addons.util.clearAllUpstreamFailures();
  fail('torrentio', 'HTTP 429');
  const rows = addons.upstreamFailures;
  assert.strictEqual(rows.length, 1, 'the fresh failure is listed');
  // Age the row past the window by hand: the ledger is time-based, and a stale failure must not keep
  // naming a source that has been working for half an hour.
  const { ageUpstreamFailure } = addons.util;
  ageUpstreamFailure('torrentio', Number(process.env.ADDON_UPSTREAM_WINDOW_MS || 30 * 60 * 1000) + 1000);
  assert.deepStrictEqual(addons.upstreamFailures, [],
    'a failure outside the window must not be reported as a current one');
});

check('the play answer carries the upstream code when the sources are down', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'hub', 'index.js'), 'utf8');
  assert.ok(/code: 'upstream-unavailable'/.test(src),
    'the play answer must have a code that means "the sources are not answering"');
  assert.ok(/addons\.upstreamFailures/.test(src),
    'the play answer must read the failure ledger');
  assert.ok(/upstream:/.test(src),
    'the play answer must carry the failing sources in its body');
});

check('the rules case is answered in its own words, not the upstream\'s', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'hub', 'index.js'), 'utf8');
  assert.ok(/code: 'rules-removed-copies'/.test(src),
    'the play answer must have a code for "this profile is not allowed these copies"');
  assert.ok(/Ask an adult profile to play this title/.test(src),
    'the rules case must say what the family can actually do about it');
  assert.ok(/kept\._copiesRemovedByRule/.test(src),
    'the rules case must read what the rule removed, not guess it from the refusals');
});

check('the rule that removes copies leaves the fact on the item', () => {
  // A rule that removes copies silently makes the play path guess, and a guess is what produced the
  // wrong answer tonight. The marker is the rule's own statement, the same shape as the language
  // rule's `_langDroppedBecause`.
  const src = fs.readFileSync(path.join(__dirname, '..', 'hub', 'rules', 'kids_allowlist.js'), 'utf8');
  assert.ok(/_copiesRemovedByRule/.test(src),
    'the kids rule must record the copies it removed');
  assert.ok(/removed:\s*removedTorrents/.test(src),
    'the record must carry how many copies were removed');
});

check('the rules case is decided before the upstream case', () => {
  // The order matters: with an add-on down AND a kids profile, both facts are true, and only one of
  // them is actionable now. The profile's rule will not change by waiting; the add-on might.
  const src = fs.readFileSync(path.join(__dirname, '..', 'hub', 'index.js'), 'utf8');
  const rules = src.indexOf("code: 'rules-removed-copies'");
  const upstream = src.indexOf("code: 'upstream-unavailable'", rules);
  assert.ok(rules > 0, 'the rules case must exist');
  assert.ok(upstream > rules, 'the rules case must be answered before the upstream case');
});

check('the play answer says a source failure is not the title\'s fault', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'hub', 'index.js'), 'utf8');
  assert.ok(/fault at the source, not with this title/.test(src),
    'the viewer must be told the fault is at the source');
});

check('healthz carries the failing sources', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'hub', 'index.js'), 'utf8');
  assert.ok(/addonUpstream/.test(src),
    'the health body must name the sources that are refusing the hub');
});

check('the ledger is asked live, not snapshotted into the health body', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'hub', 'index.js'), 'utf8');
  const at = src.indexOf('body.addonUpstream');
  assert.ok(at > 0, 'the health body must carry the ledger');
  const around = src.slice(Math.max(0, at - 700), at + 200);
  assert.ok(/failing: addons\.upstreamFailures/.test(around),
    'the health body must read the ledger live, like the other per-second blocks');
});

(async () => {
  let failed = 0;
  for (const c of CHECKS) {
    try {
      await c.fn();
      console.log('  ok  ', c.name);
    } catch (e) {
      failed++;
      console.log('  FAIL', c.name, '\n        ', e.message);
    }
  }
  fs.rmSync(data, { recursive: true, force: true });
  if (failed) {
    console.log(`ADDON UPSTREAM GATE FAILED: ${failed} of ${CHECKS.length}`);
    process.exit(1);
  }
  console.log(`ADDON UPSTREAM GATE OK (${CHECKS.length}/${CHECKS.length})`);
})();
