import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { bootHub, fetchRaw } from './_hub.mjs';

const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
if (spawnSync(ffmpeg, ['-version']).status !== 0) {
  console.log('HLS episode test skipped because FFmpeg is unavailable');
  process.exit(0);
}
const generated = spawnSync(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi',
  '-i', 'testsrc2=size=160x90:rate=24', '-t', '1', '-c:v', 'libx264', '-f', 'mpegts', 'pipe:1']);
assert.equal(generated.status, 0, generated.stderr?.toString());

const titleId = 'tt0083481';
const title = 'Spider-Man and His Amazing Friends';
const profile = 'viewer';
const requests = [];
const opened = [];
const upstream = http.createServer((req, res) => {
  const path = new URL(req.url, base);
  const send = (value) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(value));
  };
  if (path.pathname === '/manifest.json') {
    return send({ id: 'fixture.episode-meta', name: 'Fixture metadata', version: '1.0.0',
      types: ['series'], resources: ['meta'], catalogs: [] });
  }
  if (path.pathname === '/meta/series/' + titleId + '.json') {
    return send({ meta: { id: titleId, name: title, type: 'series',
      videos: [{ id: titleId + ':1:1', title: 'Triumph Of The Green Goblin', season: 1, episode: 1 }] } });
  }
  if (path.pathname === '/api/stream') {
    assert.equal(path.searchParams.get('id'), '1269');
    assert.equal(path.searchParams.get('season'), '1');
    assert.equal(path.searchParams.get('episode'), '1');
    const provider = path.searchParams.get('provider') || 'first';
    requests.push(provider);
    const answer = (imdbId, movies, alternates = []) => send({
      provider, imdbId, alternates, sources: movies.map(movie => ({ url: base + '/' + movie + '.m3u8',
        type: 'hls', quality: '720p', server: movie })),
    });
    if (provider === 'first') {
      const mirrors = Array.from({ length: 8 }, (_, index) => 'A broken primary ' + index);
      return setTimeout(() => answer(titleId, mirrors, ['image', 'wrong', 'exact', 'over-limit']), 1450);
    }
    if (provider === 'image') return answer(titleId, ['B image response']);
    if (provider === 'wrong') return answer('tt0096087', ['C wrong title']);
    if (provider === 'exact') return setTimeout(() => answer(titleId, ['D exact episode']), 1850);
    return answer(titleId, ['Over limit']);
  }
  if (path.pathname.endsWith('.m3u8')) {
    opened.push(decodeURIComponent(path.pathname));
    const segment = path.pathname.includes('primary') ? 'html.jpg'
      : path.pathname.includes('image') ? 'image.jpg' : 'working.jpg';
    res.setHeader('content-type', 'application/vnd.apple.mpegurl');
    return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n' + segment + '\n#EXT-X-ENDLIST\n');
  }
  if (path.pathname.endsWith('.jpg')) {
    res.setHeader('content-type', 'image/jpeg');
    const data = path.pathname === '/html.jpg' ? '<html>Provider error</html>'
      : path.pathname === '/image.jpg' ? Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(509)])
        : generated.stdout;
    return res.end(data);
  }
  res.writeHead(404).end();
});

await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + upstream.address().port;
let hub;
try {
  hub = await bootHub({
    label: 'hls-episode-alternates',
    env: { ADDON_ALLOW_PRIVATE: '1', FRAMEXTV_API: base, DEBRID_ENABLED: '0', GATEWAY: 'off' },
    profiles: [{ id: profile, name: 'Viewer', kind: 'adult', age: 24 }],
    seedFiles: { 'addons.json': { addons: [
      { id: 'framextv', native: true, enabled: true },
      { id: 'fixture.episode-meta', name: 'Fixture metadata', url: base + '/manifest.json', enabled: true },
    ] } },
  });
  for (const client of [{ container: 'any' }, { container: 'mp4', nativeHls: true }]) {
    const played = await hub.post('/app/v1/play', { profile, identity: 'imdb:' + titleId,
      type: 'series', season: 1, episode: 1, ...client });
    assert.equal(played.status, 200, played.text);
    assert.match(played.json.picked.label, /D exact episode/);
    assert.equal(played.json.episode.season, 1);
    assert.equal(played.json.episode.episode, 1);
    const playlist = await fetchRaw(played.json.url);
    const path = playlist.body.toString().split('\n').find(line => line.endsWith('.ts'));
    assert.ok(path, playlist.body.toString());
    const segment = await fetchRaw(new URL(path, played.json.url).href);
    assert.equal(segment.headers['content-type'], 'video/mp2t');
    assert.deepEqual(segment.body, generated.stdout);
  }
  assert.deepEqual([...new Set(requests)].sort(), ['exact', 'first', 'image', 'wrong']);
  assert.ok(!opened.some(path => path.includes('wrong title')), 'rejected the mismatched show before any media request');
  assert.ok(opened.filter(path => path.includes('broken primary')).length < 8,
    'the fallback decoded before the primary mirrors could use every opening');
  console.log('HLS EPISODE OK — a cold Play reaches the third exact provider, skips broken media and relays TS');
} finally {
  if (hub) await hub.close();
  await new Promise(resolve => upstream.close(resolve));
}
