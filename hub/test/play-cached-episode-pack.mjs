import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { bootHub, fetchRaw } from './_hub.mjs';

const id = 'tt9934301';
const identity = 'imdb:' + id;
const title = 'The Fixture Series';
const hash = 'c'.repeat(40);
const episodes = [
  { id: id + ':1:1', season: 1, episode: 1, title: 'The First Episode' },
  { id: id + ':3:8', season: 3, episode: 8, title: 'The Larger Episode' },
  { id: id + ':1:2', season: 1, episode: 2, title: 'The Missing Episode' },
];
const files = [
  { id: 2, path: 'The Fixture Series/1.01. The First Episode.mkv', data: Buffer.alloc(11 * 1024 * 1024, 0x11) },
  { id: 18, path: 'The Fixture Series/3.08. The Larger Episode.mkv', data: Buffer.alloc(14 * 1024 * 1024, 0x38) },
];
const streams = ['1.01. The First Episode.mkv', '3.08. The Larger Episode.mkv', '1.02. The Missing Episode.mkv']
  .map((filename, fileIdx) => ({
    infoHash: hash, fileIdx, name: '480p', title: title + ' 480p 👤 60 💾 ' + (130 + fileIdx) + ' MB',
    behaviorHints: { filename },
  }));
const rotateStart = process.argv.includes('--rotate');
const coldStart = process.argv.includes('--cold') || rotateStart;
const retainedStart = process.argv.includes('--retained');
let metadataArrived = !coldStart || rotateStart;
const alternateHash = 'd'.repeat(40);
const secondAlternate = 'e'.repeat(40);
const seenEpisodeHashes = new Set();
if (coldStart) streams.unshift({
  infoHash: alternateHash, fileIdx: 1, name: '1080p', title: title + ' 1080p 👤 90 💾 410 MB',
  behaviorHints: { filename: streams[0].behaviorHints.filename },
});
if (rotateStart) streams.unshift({
  infoHash: secondAlternate, fileIdx: 1, name: '1080p', title: title + ' 1080p 👤 95 💾 390 MB',
  behaviorHints: { filename: streams[0].behaviorHints.filename },
});
const coldCopies = Array.from({ length: 8 }, (_, i) => ({
  infoHash: String(i + 1).repeat(40), fileIdx: 1, name: '1080p',
  title: title + ' S01E01 1080p 👤 70 💾 ' + (200 + i) + ' MB',
}));
let legacyRequests = 0;
const fixture = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, upstream).pathname;
  const json = (body) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  if (pathname === '/manifest.json') return json({
    id: 'fixture.cached-episode-pack', name: 'Cached episode pack fixture', version: '1.0.0',
    types: ['series', 'movie'], resources: ['meta', 'stream'], catalogs: [],
  });
  if (pathname === '/meta/series/' + id + '.json') {
    return json({ meta: { id, type: 'series', name: title, videos: episodes } });
  }
  if (pathname === '/stream/movie/' + id + '.json') legacyRequests++;
  if (pathname.startsWith('/stream/series/' + id)) {
    return json({ streams: coldStart && pathname !== '/stream/series/' + id + '.json' ? coldCopies : [] });
  }
  if (pathname === '/') return json({ version: 'fixture' });
  if (pathname === '/torrents' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const query = JSON.parse(body);
    if ([hash, alternateHash, secondAlternate].includes(query.hash)) seenEpisodeHashes.add(query.hash);
    const torrent = { hash, stat_string: metadataArrived ? 'Torrent working' : 'Torrent getting info',
      total_peers: 60, file_stats: metadataArrived
        ? files.map(({ id, path, data }) => ({ id, path, length: data.length })) : [] };
    if (query.action === 'list') return json({ torrents: rotateStart && !seenEpisodeHashes.has(hash) ? [] : [torrent] });
    return json(!query.hash || query.hash === hash ? torrent : { file_stats: [], total_peers: 0 });
  }
  const file = files.find(row => pathname === `/play/${hash}/${row.id}`);
  if (file) {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const start = Number(range?.[1] || 0);
    const end = Math.min(file.data.length - 1, Number(range?.[2] || file.data.length - 1));
    if (start > end) return res.writeHead(416).end();
    const headers = { 'content-type': 'video/x-matroska', 'content-length': end - start + 1, 'accept-ranges': 'bytes' };
    if (range) headers['content-range'] = `bytes ${start}-${end}/${file.data.length}`;
    return res.writeHead(range ? 206 : 200, headers).end(file.data.subarray(start, end + 1));
  }
  res.writeHead(404).end();
});
await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
const upstream = 'http://127.0.0.1:' + fixture.address().port;
let hub;
try {
  const config = {
    label: 'play-cached-episode-pack',
    env: { GATEWAY: 'http', TORR_URL: upstream, ADDON_ALLOW_PRIVATE: '1', DEBRID_ENABLED: '0',
      FRAMEXTV_ENABLED: '0', PLAY_TOTAL_BUDGET_MS: '5000', SCENIX_ITEM_SAVE_MIN_MS: '10' },
    profiles: [{ id: 'viewer', name: 'Viewer', kind: 'adult', age: 18 }],
    seedFiles: {
      'addons.json': { addons: [
        { id: 'framextv', native: true, enabled: false },
        { id: 'fixture.cached-episode-pack', enabled: true, url: upstream + '/manifest.json' },
      ] },
      'addon-cache.json': {
        [upstream + '/stream/movie/' + id + '.json']: { at: Date.now(), body: { streams } },
      },
    },
  };
  hub = await bootHub(config);
  const query = '/app/v1/meta/' + encodeURIComponent(identity) + '?profile=viewer&type=series';
  for (let i = 0; i < (coldStart ? 1 : files.length); i++) {
    const { season, episode, title: episodeTitle } = episodes[i];
    const detail = await hub.get(query + `&season=${season}&episode=${episode}`);
    assert.equal(detail.status, 200, detail.text);
    const copies = detail.json.sources.filter(row => row.kind === 'torrent');
    const exact = copies.filter(row => row.label === `480p · ${130 + i} MB`);
    assert.equal(exact.length, 1, detail.text);
    if (!coldStart) assert.equal(copies.length, 1, detail.text);
    const body = { identity, type: 'series', profile: 'viewer', season, episode };
    let play = await hub.post('/app/v1/play', body);
    if (coldStart) {
      assert.equal(play.status, 503, play.text);
      assert.equal(play.json.warming, true, play.text);
      if (rotateStart) {
        assert.ok(seenEpisodeHashes.has(alternateHash) && seenEpisodeHashes.has(secondAlternate));
        assert.equal(play.json.code, 'episode-preparing', play.text);
      } else {
        assert.equal(play.json.code, 'episode-preparing', play.text);
        assert.ok(play.json.retryAfterMs > 0 && play.json.retryAfterMs <= 1000, play.text);
        assert.deepEqual([...seenEpisodeHashes].sort(), [hash, alternateHash]);
      }
      metadataArrived = true;
      await wait(play.json.retryAfterMs);
      play = await hub.post('/app/v1/play', body);
    }
    assert.equal(play.status, 200, play.text);
    assert.equal(play.json.episode.title, episodeTitle);
    assert.equal(play.json.torrent.fileId, files[i].id);
    const bytes = await fetchRaw(play.json.url, { Range: 'bytes=0-255' });
    assert.equal(bytes.status, 206);
    assert.deepEqual(bytes.body, files[i].data.subarray(0, 256));
  }
  if (!coldStart) {
    const bad = await hub.post('/app/v1/play', { identity, type: 'series', profile: 'viewer', season: 1, episode: 2 });
    assert.equal(bad.status, 404, bad.text);
    assert.match((bad.json.tried || []).join(' | '), /requested episode is absent from this torrent/);
  }
  assert.equal(legacyRequests, 0, 'the saved pack should not require a legacy movie lookup');
  if (retainedStart) {
    await wait(650);
    const cache = JSON.parse(await readFile(join(hub.dataDir, 'item-cache.json'), 'utf8'));
    assert.equal(cache[identity]._verifiedEpisodeSources.length, 2);
    await hub.close();
    hub = await bootHub({
      ...config, seedFiles: { ...config.seedFiles, 'addon-cache.json': {}, 'item-cache.json': cache },
    });
    const play = await hub.post('/app/v1/play', { identity, type: 'series', profile: 'viewer', season: 1, episode: 1 });
    assert.equal(play.status, 200, play.text);
    assert.equal(play.json.torrent.fileId, 2);
    const head = await fetchRaw(play.json.url, { Range: 'bytes=0-255' });
    assert.deepEqual(head.body, files[0].data.subarray(0, 256));
  }
  console.log(rotateStart
    ? 'ROTATING EPISODE OK — first two silent matches leave room for a third exact source on the automatic retry'
    : coldStart
    ? 'COLD CACHED EPISODE OK — warms two hashes together, then automatically serves the exact file'
    : retainedStart ? 'RETAINED EPISODE OK — the exact measured source survives upstream cache eviction and Hub restart'
      : 'CACHED EPISODE PACK OK — each episode gets its own file and an unmatched file is refused');
} finally {
  if (hub) await hub.close();
  fixture.closeAllConnections();
  await new Promise(resolve => fixture.close(resolve));
}
