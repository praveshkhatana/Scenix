/*
 * Standalone unit gate for hub/providers/community-index.js.
 *
 * Run: node hub/test/community-index.mjs   (the hub test runner picks this up too)
 *
 * Fake q.php servers live on 127.0.0.1 only. No hub boot, no outbound network,
 * and the whole run lands well under thirty seconds. Every server is closed in
 * the cleanup path even when an assertion throws first.
 *
 * Household facts this gate guards, in order of how badly they would be lost
 * silently:
 *   1. A dead swarm is never shipped: rows whose seeders parse to zero or less
 *      are dropped before anything leaves the provider.
 *   2. A blocked first mirror costs one probe, not every query: the chain falls
 *      through to the next base and that base serves.
 *   3. The top-N slice holds: fifteen healthy rows ship exactly the twelve
 *      busiest, in seeders-descending order.
 *   4. What ships downstream is the bare forty-hex info-hash, exactly as the
 *      row carried it - Scenix turns it into a magnet internally.
 *   5. Neutrality: the shipped file never spells the industry noun, its
 *      user-facing name is "Community Index", and the file stays pure ASCII
 *      with no emoji and no stray glyphs.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { die, finish } from './_hub.mjs';

const require = createRequire(import.meta.url);
const provider = require('../providers/community-index.js');
const LABEL = 'community-index';
const PROVIDER_FILE = fileURLToPath(new URL('../providers/community-index.js', import.meta.url));

// Deterministic, distinct forty-hex addresses.
const HASH = (n) => String(n).padStart(2, '0') + 'abcdef0123456789'.repeat(5).slice(0, 38);

// api-bay style rows: every scalar arrives as a string, exactly like the live API.
const ROW = (over) => ({
  id: '1',
  name: 'Untitled row',
  info_hash: '',
  leechers: '3',
  seeders: '1',
  size: '734003200',
  num_files: '1',
  username: 'someone',
  added: '1700000000',
  status: '0',
  category: '207',
  imdb: '',
  ...over,
});

// A q.php stand-in: counts every query it answers and serves canned rows.
function serve(responder) {
  const state = { hits: [] };
  const server = http.createServer((req, res) => {
    const query = new URL(req.url, 'http://127.0.0.1').searchParams.get('q') || '';
    state.hits.push(query);
    const body = JSON.stringify(responder(query));
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  });
  state.server = server;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      state.origin = 'http://127.0.0.1:' + server.address().port;
      resolve(state);
    });
  });
}

// A port nobody listens on: connecting refuses instantly, standing in for a blocked domain.
function deadOrigin() {
  return new Promise((resolve, reject) => {
    const scout = net.createServer();
    scout.once('error', reject);
    scout.listen(0, '127.0.0.1', () => {
      const port = scout.address().port;
      scout.close(() => resolve('http://127.0.0.1:' + port));
    });
  });
}

const servers = [];
const savedEndpoints = process.env.COMMUNITY_INDEX_ENDPOINTS;
const savedProxy = process.env.COMMUNITY_INDEX_PROXY;
let failure = null;

try {
  // Defensive: the default path must work with no proxy in the environment.
  process.env.COMMUNITY_INDEX_PROXY = '';

  // 1 + 3 + 4: seeders filter, top-N slice, bare-hash passthrough.
  const seeds = {
    14: 900, 15: 800, 13: 700, 2: 300, 8: 250, 12: 200,
    6: 150, 10: 100, 4: 90, 11: 80, 1: 70, 9: 60,
    3: 50, 5: 40, 7: 30,
  };
  const healthy = [];
  for (let i = 1; i <= 15; i++) {
    healthy.push(ROW({ info_hash: HASH(i), seeders: String(seeds[i]), name: 'Filter Case Row ' + i + ' 1080p' }));
  }
  const drops = [
    ROW({ info_hash: HASH(16), seeders: '0', name: 'Zero Seeders Row' }),
    ROW({ info_hash: '', seeders: '500', name: 'Empty Hash Row' }),
    ROW({ info_hash: 'tooshort', seeders: '500', name: 'Short Hash Row' }),
    ROW({ info_hash: HASH(17), seeders: 'lots', name: 'Unparsable Seeders Row' }),
  ];
  const dropHashes = drops.map((row) => row.info_hash);
  const primary = await serve(() => healthy.concat(drops));
  servers.push(primary);
  process.env.COMMUNITY_INDEX_ENDPOINTS = primary.origin;

  const streamed = await provider.stream('filtercase');
  assert.equal(streamed.streams.length, 12, 'fifteen healthy rows minus the top-N slice of twelve');
  const order = streamed.streams.map((s) => s.infoHash);
  const expected = [14, 15, 13, 2, 8, 12, 6, 10, 4, 11, 1, 9].map(HASH);
  assert.deepEqual(order, expected, 'seeders-descending order decides who ships');
  for (const s of streamed.streams) {
    assert.match(s.infoHash, /^[a-f0-9]{40}$/i, 'every stream carries a bare forty-hex infoHash');
    assert.ok(!dropHashes.includes(s.infoHash), 'a dropped row never reaches the client');
    assert.ok(typeof s.name === 'string' && s.name.length > 0, 'stream name present');
    assert.ok(typeof s.title === 'string' && s.title.length > 0, 'stream title present');
    assert.ok(!/piracy/i.test(s.name + ' ' + s.title), 'stream copy stays neutral');
    assert.ok(s.behaviorHints && typeof s.behaviorHints === 'object', 'minimal behaviorHints present');
  }

  // 2: mirror fallback - a dead first base costs one probe, the second serves.
  const dead = await deadOrigin();
  const secondary = await serve(() => [
    ROW({ info_hash: HASH(21), seeders: '7', name: 'Mirror Case Alpha 720p' }),
    ROW({ info_hash: HASH(22), seeders: '4', name: 'Mirror Case Beta 480p' }),
  ]);
  servers.push(secondary);
  process.env.COMMUNITY_INDEX_ENDPOINTS = [dead, secondary.origin].join(',');
  const mirrored = await provider.stream('mirrorcase');
  assert.equal(mirrored.streams.length, 2, 'the second mirror served both rows');
  assert.ok(secondary.hits.includes('mirrorcase'), 'the dead first base fell through to the second');
  assert.equal(provider.stats().endpoint, secondary.origin, 'the answering base sticks for this process');

  // 2b: an imdb-id query lets the matching row lead, however thin its swarm.
  const imdbHash = HASH(31);
  const hintServer = await serve(() => [
    ROW({ info_hash: HASH(32), seeders: '90', imdb: 'tt9999999', name: 'Heavy Decoy One' }),
    ROW({ info_hash: imdbHash, seeders: '3', imdb: 'TT0111161', name: 'The Wanted Title 1994 1080p' }),
    ROW({ info_hash: HASH(33), seeders: '50', imdb: '', name: 'Heavy Decoy Two' }),
  ]);
  servers.push(hintServer);
  process.env.COMMUNITY_INDEX_ENDPOINTS = hintServer.origin;
  const hinted = await provider.stream('some film tt0111161');
  assert.equal(hinted.streams.length, 3, 'nothing is lost by preferring the match');
  assert.equal(hinted.streams[0].infoHash, imdbHash, 'the imdb-matched row leads despite three seeders');

  // The playable shapes: a bare hash plays, a magnet is the transport word.
  const played = await provider.play(imdbHash, null);
  assert.equal(played.url, 'magnet:?xt=urn:btih:' + imdbHash, 'play hands an openable magnet URI');
  assert.equal(played.infoHash, imdbHash, 'play echoes the bare hash');
  assert.equal(
    provider.magnetFor('ci:' + imdbHash, { infoHash: imdbHash }),
    'magnet:?xt=urn:btih:' + imdbHash,
    'magnetFor builds the tracker-less magnet'
  );

  // 4 continued: catalog items carry the same playable source, and a library
  // sweep with an empty search must not touch the network at all.
  const hitsBefore = primary.hits.length;
  const items = await provider.catalog('search', { search: 'filtercase' });
  assert.equal(items.length, 12, 'the catalog answers the same twelve titles');
  for (const item of items) {
    assert.match(item.identity, /^ci:[a-f0-9]{40}$/i, 'catalog identity rides the ci: namespace');
    const src = item.sources[0];
    assert.equal(src.kind, 'torrent', 'the source is a torrent copy');
    assert.equal(src._addon, 'community-index', 'the source routes play back to this provider');
    assert.match(src.infoHash, /^[a-f0-9]{40}$/i, 'the source carries the bare hash');
    assert.equal(typeof src.seeders, 'number', 'seeders is numeric for the hub peer column');
    assert.ok(Number.isFinite(src.seeders) && src.seeders > 0, 'a live swarm only');
  }
  const sweep = await provider.catalog('search', {});
  assert.deepEqual(sweep, [], 'an empty search never pays a network trip');
  assert.equal(primary.hits.length, hitsBefore, 'the library sweep issued zero requests');

  // 5: neutrality of the shipped file itself.
  assert.equal(provider.name, 'Community Index', 'the user-facing name is exactly "Community Index"');
  const providerSource = fs.readFileSync(PROVIDER_FILE, 'utf8');
  assert.ok(!/piracy/i.test(providerSource), 'the industry noun appears nowhere in the shipped file');
  for (const ch of providerSource) {
    const code = ch.codePointAt(0);
    assert.ok(
      code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 126),
      'the shipped file is pure ASCII: no emoji, no stray glyphs (U+' + code.toString(16).toUpperCase() + ')'
    );
  }
  assert.ok(
    !/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(providerSource),
    'no CJK-range glyphs by codepoint either'
  );
} catch (err) {
  failure = err;
} finally {
  for (const s of servers) {
    try { s.server.closeAllConnections(); } catch {}
    try { s.server.close(); } catch {}
  }
  if (savedEndpoints === undefined) delete process.env.COMMUNITY_INDEX_ENDPOINTS;
  else process.env.COMMUNITY_INDEX_ENDPOINTS = savedEndpoints;
  if (savedProxy === undefined) delete process.env.COMMUNITY_INDEX_PROXY;
  else process.env.COMMUNITY_INDEX_PROXY = savedProxy;
}

if (failure) die(failure);
finish(LABEL, 'seeders filter, mirror fallback, top-N slice, bare hashes, neutrality');