#!/usr/bin/env node
/*
 * scripts/check-debridge-layer.mjs — offline proof of the account-free speed path.
 *
 * Wave 312 added core/debridge.js (cached-hash intelligence + debrid-backed instance recognition)
 * and two margins in rules/source_ranking.js. This script proves the whole chain without touching
 * the internet: a stub HTTP server on 127.0.0.1 answers cached-hash lookups, the decorate step
 * stamps _cacheKnown, and the ranking rule demonstrably lifts a known-cached copy and a
 * debrid-backed instance when local copies are thin — and suppresses the latter when they are not.
 *
 *   node scripts/check-debridge-layer.mjs
 *
 * What it would catch: a decorate step that throws into the play path, a memo that forgets or
 * over-forgets, a mount-URL detector that fires on innocent hosts, and a ranking margin that
 * never reaches the sorted sheet.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

// The stub answers four shapes so the tolerant parser meets real traffic:
//   /cached/aa..  -> {"cached":true}       a known-cached hash (JSON)
//   /cached/bb..  -> false                 a plain-text miss
//   /cached/cc..  -> {"result":"uncached"} a JSON miss phrased as a result string
//   /cached/dd..  -> maybe                 unclear: must not be memorised
let hits = 0;
const server = http.createServer((req, res) => {
  hits++;
  const hash = String(req.url || '').split('/').pop().toLowerCase();
  res.writeHead(200, { 'content-type': 'application/json' });
  if (hash.startsWith('aa')) res.end('{"cached":true}');
  else if (hash.startsWith('bb')) res.end('false');
  else if (hash.startsWith('cc')) res.end('{"result":"uncached"}');
  else res.end('maybe');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

// Configuration happens before the module loads: core/debridge.js freezes its config at require.
process.env.DEBRIDGE_CACHE_URL = 'http://127.0.0.1:' + port + '/cached/{hash}';
process.env.DEBRIDGE_BACKED_HINT = 'relay.example';

const debridge = require(path.join('..', 'hub', 'core', 'debridge.js'));

const MAGNET = (ch) => 'magnet:?xt=urn:btih:' + ch.repeat(40);
let group = 0;
function ok(msg) { group++; console.log('  ok  ' + msg); }

(async () => {
  // 1. The answer parser reads every shape the wild world actually sends, and refuses to guess.
  {
    assert.equal(debridge._parseAnswer('true'), true);
    assert.equal(debridge._parseAnswer('TRUE'), true);
    assert.equal(debridge._parseAnswer('{"cached":true}'), true);
    assert.equal(debridge._parseAnswer('false'), false);
    assert.equal(debridge._parseAnswer('{"cached":false}'), false);
    assert.equal(debridge._parseAnswer('{"result":"uncached"}'), false);
    assert.equal(debridge._parseAnswer('{"data":{"cached":true}}'), true);
    assert.equal(debridge._parseAnswer('maybe'), null, 'an unclear body is not a lie');
    assert.equal(debridge._parseAnswer(''), null);
    ok('the answer parser reads JSON, plain text, and result strings without guessing');
  }

  // 2. Hash extraction from whatever field carries the magnet.
  {
    assert.equal(debridge.hashOfSource({ _torrent: { magnet: MAGNET('a') } }), 'a'.repeat(40));
    assert.equal(debridge.hashOfSource({ magnet: 'magnet:?xt=urn:btih:' + 'B'.repeat(40) }), 'b'.repeat(40),
      'an upper-case btih is normalised to lower case');
    assert.equal(debridge.hashOfSource({ infoHash: 'c'.repeat(40) }), 'c'.repeat(40));
    assert.equal(debridge.hashOfSource({ kind: 'hls', _url: 'https://x.tld/a.m3u8' }), null,
      'a plain http stream carries no hash and is left alone');
    ok('info hashes are extracted from magnets, infoHash fields, and normalised');
  }

  // 3. Template filling supports the three placeholders and passes anything else through.
  {
    assert.equal(debridge._fillTemplate('http://h/cached/{hash}', 'ab'), 'http://h/cached/ab');
    assert.equal(debridge._fillTemplate('http://h/cached/{HASH}', 'ab'), 'http://h/cached/AB');
    assert.equal(debridge._fillTemplate('http://h/cached/%s', 'ab'), 'http://h/cached/ab');
    assert.equal(debridge._fillTemplate('http://h/cached', 'ab'), 'http://h/cached');
    ok('the URL template fills {hash}, {HASH}, and %s, and tolerates no placeholder');
  }

  // 4. Mount detection: the debrid option segment fires; innocent hosts do not.
  {
    assert.equal(debridge.isDebridBackedMount('https://svc.tld/debrid=real-debrid:secret/manifest.json'), true);
    assert.equal(debridge.isDebridBackedMount('https://svc.tld/debrid/manifest.json'), true);
    assert.equal(debridge.isDebridBackedMount('https://svc.tld/manifest.json?debrid=alldebrid'), true);
    assert.equal(debridge.isDebridBackedMount('https://svc.tld/manifest.json'), false);
    assert.equal(debridge.isDebridBackedMount('https://relay.example/x/manifest.json'), true,
      'the operator hint marks a host without any URL segment');
    assert.equal(debridge.isDebridBackedMount('https://ndebrid.example.org/manifest.json'), false,
      'a host that merely contains the word is not evidence');
    assert.equal(debridge.isDebridBackedEntry({ entry: { url: 'https://svc.tld/debrid=real-debrid:t/manifest.json' }, native: true }), true);
    assert.equal(debridge.isDebridBackedEntry({ url: 'https://svc.tld/debrid/manifest.json' }), true);
    assert.equal(debridge.isDebridBackedEntry({ debridBacked: true }), true);
    assert.equal(debridge.isDebridBackedEntry(null), false);
    ok('debrid-backed mounts are recognised by URL segment, query, entry flag, and host hint');
  }

  // 5. Decoration against the stub: stamps land, and the memo prevents re-asking.
  {
    const sources = [
      { id: 'known', kind: 'torrent', _torrent: { magnet: MAGNET('a') }, seeders: 0 },
      { id: 'miss-json', kind: 'torrent', _torrent: { magnet: MAGNET('b') }, seeders: 0 },
      { id: 'miss-result', kind: 'torrent', _torrent: { magnet: MAGNET('c') }, seeders: 0 },
      { id: 'unclear', kind: 'torrent', _torrent: { magnet: MAGNET('d') }, seeders: 0 },
      { id: 'stream', kind: 'hls', _url: 'https://x.tld/a.m3u8' },
    ];
    const before = hits;
    const returned = await debridge.decorateSources(sources);
    assert.equal(returned, 1, 'exactly one known-cached copy is reported');
    assert.equal(hits - before, 4, 'four hashes were asked for; the hash-less stream was not');
    assert.equal(sources[0]._cacheKnown, true);
    assert.equal(sources[1]._cacheKnown, false);
    assert.equal(sources[2]._cacheKnown, false);
    assert.equal(sources[3]._cacheKnown, false, 'an unclear body counts as no signal for this press');
    assert.equal(sources[4]._cacheKnown, undefined, 'a stream without a hash is never touched');

    // Fresh objects, same hashes: hits and misses come from the memo, and only the unclear
    // answer (never memorised) goes back to the network.
    const again = [
      { id: 'known2', kind: 'torrent', _torrent: { magnet: MAGNET('a') }, seeders: 0 },
      { id: 'miss2', kind: 'torrent', _torrent: { magnet: MAGNET('b') }, seeders: 0 },
      { id: 'unclear2', kind: 'torrent', _torrent: { magnet: MAGNET('d') }, seeders: 0 },
    ];
    const beforeSecond = hits;
    await debridge.decorateSources(again);
    assert.equal(hits - beforeSecond, 1, 'the memo served two answers; only the unclear one went out again');
    assert.equal(again[0]._cacheKnown, true);
    ok('decorateSources stamps _cacheKnown, memoises answers, and never touches hash-less streams');
  }

  // 6. The debrid-account peek is graceful with no account configured.
  {
    const known = debridge.accountKnows({ kind: 'torrent', _torrent: { magnet: MAGNET('a') } });
    assert.equal(known, false, 'no account configured means no positive cache, and no throw');
    ok('accountKnows degrades to false without a configured debrid account');
  }

  // 7. The ranking rule: a known-cached copy leads, and a debrid-backed instance leads only
  //    when local copies are thin — and loses its margin when they are not.
  {
    const ranking = require(path.join('..', 'hub', 'rules', 'source_ranking.js'));
    const PROFILE = {
      id: 'debridge-test',
      prefs: { quality: '1080p' },
      rules: { 'language-allowlist': { allow: [] } },
    };
    const rank = (sources) => {
      const item = {
        identity: 'imdb:tt0000001', title: 'Test Film', type: 'movie', durationMs: 5400e3,
        sources: sources.map((s) => ({ kind: 'torrent', ...s })),
      };
      return ranking.apply(item, { profile: PROFILE, qualityTier: null }).then(() => item.sources);
    };
    const base = {
      quality: '1080p', band: '1080p', sizeBytes: 2e9, seeders: 0,
      audioTracks: [], langsStated: true,
    };

    // 7a. Known-cached hash lifts an otherwise identical copy to the top of the sheet.
    const cachedRows = await rank([
      { id: 'cold', label: 'cold copy', ...base, _torrent: { magnet: MAGNET('b') } },
      { id: 'hot', label: 'cached copy', ...base, _cacheKnown: true, _torrent: { magnet: MAGNET('a') } },
    ]);
    assert.equal(cachedRows[0].id, 'hot', 'the known-cached copy must lead the sheet');
    assert.ok(cachedRows[0].why.some((w) => /cached by a debrid service/i.test(w)),
      'and the sheet must say why: ' + JSON.stringify(cachedRows[0].why));
    assert.equal(cachedRows.length, 2, 'the cold copy stays listed');

    // 7b. Thin local copies (swarms at zero) let a debrid-backed instance take the lead.
    const backedRows = await rank([
      { id: 'plain', label: 'plain thin copy', ...base, _torrent: { magnet: MAGNET('b') } },
      { id: 'backed', label: 'backed thin copy', ...base, _addonDebridBacked: true, _torrent: { magnet: MAGNET('c') } },
    ]);
    assert.equal(backedRows[0].id, 'backed', 'with nothing healthy at home, the backed instance plays first');
    assert.ok(backedRows[0].why.some((w) => /debrid-backed/i.test(w)),
      'and it must say why: ' + JSON.stringify(backedRows[0].why));

    // 7c. A healthy local copy cancels the preference: the margin is situational, not permanent.
    const healthy = await rank([
      { id: 'healthy', label: 'healthy local copy', ...base, seeders: 40, _torrent: { magnet: MAGNET('b') } },
      { id: 'backed-thin', label: 'backed thin copy', ...base, _addonDebridBacked: true, _torrent: { magnet: MAGNET('c') } },
    ]);
    assert.equal(healthy[0].id, 'healthy', 'a healthy swarm outranks the backed instance');
    assert.ok(!healthy.find((s) => s.id === 'backed-thin').why.some((w) => /debrid-backed/i.test(w)),
      'the backed copy keeps its place but loses the endorsement it does not need');
    ok('the ranking rule lifts cached hashes and backed instances exactly when it should');
  }

  // 8. Stats describe the live configuration for operators.
  {
    const stats = debridge.stats();
    assert.equal(stats.enabled, true);
    assert.equal(stats.cacheUrlSet, true);
    assert.equal(stats.tokenSet, false);
    assert.equal(typeof stats.memoEntries, 'number');
    assert.ok(debridge.enabled());
    ok('stats() reports the configured layer without leaking the token');
  }

  server.close();
  console.log('\nscripts/check-debridge-layer.mjs: ' + group
    + ' groups passed — the account-free speed path decorates, memoises, and re-ranks as designed.');
})().catch((e) => { console.error(e); process.exit(1); });