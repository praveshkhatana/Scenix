import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { bootHub, fetchRaw, fixtureBytes } from './_hub.mjs';

const imdb = 'tt34498564';
const identity = 'imdb:' + imdb;
const hash = 'b'.repeat(40);
const payload = fixtureBytes(12 * 1024 * 1024);
const partial = !process.argv.includes('--full');
const bursty = partial && !process.argv.includes('--partial');
const available = bursty ? 10 * 1024 * 1024 : partial ? 7.75 * 1024 * 1024 : payload.length;
let hlsRequests = 0;
let hub;
const origin = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, endpoint);
  const send = data => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  if (pathname === '/manifest.json') return send({ id: 'fixture.ready', version: '1.0.0', name: 'Ready copy fixture',
    types: ['movie'], resources: ['stream', 'meta'], catalogs: [] });
  if (pathname === '/meta/movie/' + imdb + '.json') return send({ meta: { id: imdb, type: 'movie', name: 'The Vvaan' } });
  if (pathname === '/stream/movie/' + imdb + '.json') return send({ streams: [{ infoHash: hash, fileIdx: 1,
    name: '480p', title: 'The Vvaan 480p 👤 12 💾 130 MB' }] });
  if (pathname === '/api/stream') return send({ imdbId: imdb, sources: [{ url: endpoint + '/cold.m3u8',
    server: 'Unavailable HD', quality: '1080p', type: 'hls' }] });
  if (pathname.startsWith('/api/movie')) return send({ id: 1384514, type: 'movie', title: 'The Vvaan' });
  if (pathname === '/cold.m3u8') {
    hlsRequests++;
    return res.writeHead(503).end();
  }
  if (pathname === '/') return send({ version: 'fixture' });
  if (pathname === '/torrents' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const torrent = { hash, stat_string: 'Torrent working', total_peers: 12, torrent_size: payload.length,
      file_stats: [{ id: 1, path: 'The.Vvaan.480p.mkv', length: payload.length }] };
    return send(JSON.parse(body).action === 'list' ? { torrents: [torrent] } : torrent);
  }
  if (pathname === '/play/' + hash + '/1') {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const start = Number(range?.[1] || 0);
    const end = Math.min(payload.length - 1, Number(range?.[2] || payload.length - 1));
    if (start > end) return res.writeHead(416, { 'content-range': `bytes */${payload.length}` }).end();
    const headers = { 'content-type': 'video/x-matroska', 'content-length': end - start + 1, 'accept-ranges': 'bytes' };
    if (range) headers['content-range'] = `bytes ${start}-${end}/${payload.length}`;
    res.writeHead(range ? 206 : 200, headers);
    const delivered = payload.subarray(start, Math.min(available, end + 1));
    if (end < available) return res.end(delivered);
    return res.write(delivered);
  }
  res.writeHead(404).end();
});
await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
const endpoint = 'http://127.0.0.1:' + origin.address().port;
try {
  hub = await bootHub({ label: 'play-ready-source',
    env: { GATEWAY: 'http', TORR_URL: endpoint, FRAMEXTV_API: endpoint,
      ADDON_ALLOW_PRIVATE: '1', DEBRID_ENABLED: '0', PLAY_TOTAL_BUDGET_MS: '5000' },
    profiles: [{ id: 'viewer', name: 'Viewer', kind: 'adult', age: 18 }],
    seedFiles: { 'settings.json': { playback: bursty ? { preBufferMB: 16, rateWindowMs: 500 } : { preBufferMB: 8 } },
      'addons.json': { addons: [{ id: 'framextv', native: true, enabled: true },
        { id: 'fixture.ready', enabled: true, url: endpoint + '/manifest.json' }] } },
  });
  const detail = await hub.get('/app/v1/meta/' + encodeURIComponent(identity) + '?profile=viewer&type=movie');
  assert.equal(detail.status, 200, detail.text);
  const low = detail.json.sources.find(s => s.kind === 'torrent');
  const high = detail.json.sources.find(s => s.kind === 'hls');
  assert.ok(low?.id && high?.id, detail.text);
  const play = { identity, profile: 'viewer', type: 'movie', container: 'any' };
  const proxy = new URL('/app/v1/proxy', hub.base);
  proxy.searchParams.set('u', endpoint + '/play/' + hash + '/1');
  proxy.searchParams.set('need', bursty ? '1.8' : '2.5');
  const head = await fetchRaw(proxy.href, { Range: 'bytes=0-255' });
  assert.equal(head.status, 206, head.body.toString('utf8', 0, 256));
  if (bursty) {
    const settleBy = Date.now() + 5000;
    let buffer;
    do {
      buffer = (await hub.get('/healthz')).json.readahead.buffer.find(copy => copy.key === hash + ':1');
      if (buffer?.slowRun > 0 && buffer.bufferedSec >= 30) break;
      await wait(100);
    } while (Date.now() < settleBy);
    assert.ok(buffer?.slowRun > 0 && buffer.bufferedSec >= 30, JSON.stringify(buffer));
    assert.equal(buffer.starved, false, 'a full opening can absorb a quiet download window');
  } else {
    await wait(150);
  }
  const before = hlsRequests;
  const automatic = await hub.post('/app/v1/play', play);
  assert.equal(automatic.status, 200, automatic.text);
  assert.equal(automatic.json.picked.id, low.id, automatic.text);
  assert.equal(hlsRequests, before, 'an already buffered opening must not wait on the cold higher source');
  assert.ok(automatic.json.tried.some(s => /seated without re-timing/.test(s)), automatic.text);
  if (partial && !bursty) {
    assert.equal(automatic.json.prebuffer.complete, false, 'the bytes remain below the prebuffer byte target');
    assert.ok(automatic.json.prebuffer.sec >= 15, automatic.text);
  }
  const stream = await fetchRaw(automatic.json.url, { Range: 'bytes=0-255' });
  assert.equal(stream.status, 206);
  assert.deepEqual(stream.body, payload.subarray(0, 256));
  await hub.post('/app/v1/play', { ...play, source: { id: high.id } });
  assert.ok(hlsRequests > before, 'manual copy selection must still open the requested high source');
  console.log('READY SOURCE OK — the buffered opening plays before an unavailable high rendition, and manual selection stays explicit');
} finally {
  if (hub) await hub.close();
  origin.closeAllConnections();
  await new Promise(resolve => origin.close(resolve));
}
