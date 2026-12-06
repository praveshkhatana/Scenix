import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { bootHub, fetchRaw } from './_hub.mjs';

const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
if (spawnSync(ffmpeg, ['-version']).status !== 0) {
  console.log('REMUX COPY FAILOVER — skipped because ffmpeg is unavailable');
  process.exit(0);
}
const fixture = spawnSync(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i',
  'testsrc2=size=160x90:rate=24', '-t', '2', '-c:v', 'libx264', '-f', 'matroska', 'pipe:1']);
assert.equal(fixture.status, 0, fixture.stderr.toString());
const movieId = 'tt30406071';
const broken = 'a'.repeat(40);
const healthy = 'b'.repeat(40);
const sources = [
  { infoHash: broken, fileIdx: 1, name: '1080p', behaviorHints: { filename: 'Garden.Shift.1080p.mkv' }, title: 'Garden Shift 1080p 👤 200 💾 512 MB' },
  { infoHash: broken, fileIdx: 1, name: '720p', behaviorHints: { filename: 'Garden.Shift.720p.mkv' }, title: 'Garden Shift 720p 👤 190 💾 390 MB' },
  { infoHash: healthy, fileIdx: 1, name: '480p', title: 'Garden Shift 480p 👤 90 💾 120 MB' },
];
const torrents = [broken, healthy].map(hash => ({
  hash, stat_string: 'Torrent working', torrent_size: 12 * 1024 * 1024, total_peers: 100,
  file_stats: [{ id: 1, path: 'Garden.Shift.mkv', length: 12 * 1024 * 1024 }],
}));
let corruptReads = 0;
const origin = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (value) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  if (url.pathname === '/') return send({ version: 'fixture' });
  if (url.pathname === '/manifest.json') return send({ id: 'fixture.invalid-opening', name: 'Invalid Opening',
    version: '1.0.0', types: ['movie'], resources: ['meta', 'stream'], catalogs: [] });
  if (url.pathname === '/stream/movie/' + movieId + '.json') return send({ streams: sources });
  if (url.pathname === '/meta/movie/' + movieId + '.json') {
    return send({ meta: { id: movieId, type: 'movie', name: 'Garden Shift' } });
  }
  if (url.pathname === '/torrents' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const query = JSON.parse(body);
    if (query.action === 'list') return send({ torrents });
    return send(torrents.find(torrent => torrent.hash === query.hash) || {});
  }
  const file = /^\/play\/([a-f0-9]+)\/1$/.exec(url.pathname);
  if (file) {
    const invalid = file[1] === broken;
    if (invalid) corruptReads++;
    const bytes = invalid ? Buffer.alloc(fixture.stdout.length) : fixture.stdout;
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const start = Number(range?.[1] || 0);
    const end = Math.min(bytes.length - 1, Number(range?.[2] || bytes.length - 1));
    if (start > end) return res.writeHead(416, { 'content-range': `bytes */${bytes.length}` }).end();
    const headers = { 'content-type': 'video/x-matroska', 'accept-ranges': 'bytes', 'content-length': end - start + 1 };
    if (range) headers['content-range'] = `bytes ${start}-${end}/${bytes.length}`;
    return res.writeHead(range ? 206 : 200, headers).end(bytes.subarray(start, end + 1));
  }
  res.writeHead(404).end();
});
await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
const upstream = 'http://127.0.0.1:' + origin.address().port;
const request = { identity: 'imdb:' + movieId, type: 'movie', profile: 'viewer', container: 'mp4' };
let hub;
try {
  hub = await bootHub({ label: 'remux-copy-failover',
    env: { GATEWAY: 'http', TORR_URL: upstream, ADDON_ALLOW_PRIVATE: '1', FRAMEXTV_ENABLED: '0',
      DEBRID_ENABLED: '0', PLAY_TOTAL_BUDGET_MS: '6000' },
    profiles: [{ id: 'viewer', name: 'Viewer', kind: 'adult' }],
    seedFiles: { 'addons.json': { addons: [{ id: 'fixture.invalid-opening', enabled: true, url: upstream + '/manifest.json' }] } },
  });
  const remux = '/app/v1/remux?ap=none&u=' + encodeURIComponent(upstream + '/play/' + broken + '/1');
  const failed = await hub.get(remux);
  assert.equal(failed.status, 502, failed.text);
  assert.match(failed.json.detail, /EBML|invalid data/i);
  assert.ok(corruptReads > 0);
  const meta = await hub.get('/app/v1/meta/' + encodeURIComponent(request.identity) + '?profile=viewer&type=movie');
  const [alias] = meta.json.sources.filter(source => source.label.includes('1080p'));
  assert.ok(alias?.id);
  const result = await hub.post('/app/v1/switch', { ...request, exclude: [alias.id] });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.picked.quality, '480p', result.text);
  assert.ok(result.json.tried.some(line => /unreadable video header/.test(line)), result.text);
  const video = await fetchRaw(result.json.url, { Range: 'bytes=0-' });
  assert.equal(video.status, 200, video.body.toString('utf8', 0, 160));
  const decoded = spawnSync(ffmpeg, ['-loglevel', 'error', '-i', 'pipe:0',
    '-frames:v', '1', '-progress', 'pipe:1', '-f', 'null', '-'], { input: video.body, encoding: 'utf8' });
  assert.equal(decoded.status, 0, decoded.stderr);
  assert.match(decoded.stdout, /^frame=1$/m);
  console.log('REMUX COPY FAILOVER OK — rejected the same corrupt torrent under a second label and decoded its alternate');
} finally {
  if (hub) await hub.close();
  origin.closeAllConnections();
  await new Promise(resolve => origin.close(resolve));
}
