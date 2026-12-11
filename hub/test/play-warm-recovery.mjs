import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { bootHub, fetchRaw, fixtureBytes } from './_hub.mjs';

const identity = 'imdb:tt0083481';
const profile = { id: 'viewer', name: 'Viewer', kind: 'adult', age: 18 };
const hash = 'a'.repeat(40);
const avi = process.argv.includes('--avi');
const browserMpeg2 = process.argv.includes('--mpeg2');
const realVideo = avi || browserMpeg2;
const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
const payloadSize = 11 * 1024 * 1024;
const payload = realVideo ? Buffer.alloc(payloadSize) : fixtureBytes(payloadSize);
if (realVideo) {
  const fixture = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=300', '-t', '3',
    '-c:v', avi ? 'mpeg4' : 'mpeg2video', '-c:a', avi ? 'libmp3lame' : 'ac3',
    '-f', avi ? 'avi' : 'matroska', 'pipe:1']);
  assert.equal(fixture.status, 0, fixture.stderr?.toString());
  fixture.stdout.copy(payload);
}
const pending = new Set();
let hasPieces = false;
let engineReads = 0;
const json = (res, value) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
const metadata = {
  id: 'tt0083481', type: 'series', name: 'Spider-Man and His Amazing Friends', year: '1981',
  videos: [{ id: 'tt0083481:1:1', season: 1, episode: 1, title: 'Triumph of the Green Goblin' }],
};

const fixture = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, origin).pathname;
  if (pathname === '/manifest.json') {
    return json(res, { id: 'fixture.swarm', name: 'Warm swarm fixture', version: '1.0.0',
      types: ['series'], resources: ['meta', 'stream'], catalogs: [] });
  }
  if (pathname === '/meta/series/tt0083481.json') return json(res, { meta: metadata });
  if (pathname.startsWith('/stream/series/tt0083481')) {
    return json(res, { streams: [{ infoHash: hash, fileIdx: 1, name: '720p',
      title: 'Spider Man and His Amazing Friends S01E01 720p 👤 8 💾 199 MB' }] });
  }
  if (pathname === '/' && req.method === 'GET') return json(res, { version: 'fixture' });
  if (pathname === '/torrents' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { action } = JSON.parse(body);
    const fileName = `Spider.Man.and.His.Amazing.Friends.S01E01.720p.${avi ? 'avi' : 'mkv'}`;
    const torrent = { hash, stat_string: 'Torrent working', total_peers: 8, torrent_size: payload.length,
      file_stats: [{ id: 1, path: fileName, length: payload.length }] };
    return json(res, action === 'list' ? { torrents: [torrent] } : torrent);
  }
  if (pathname === '/play/' + hash + '/1') {
    engineReads++;
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const start = Number(range?.[1] || 0);
    const end = Math.min(payload.length - 1, Number(range?.[2] || payload.length - 1));
    if (start > end) return res.writeHead(416, { 'content-range': `bytes */${payload.length}` }).end();
    const headers = { 'content-type': 'video/x-matroska', 'content-length': end - start + 1,
      'accept-ranges': 'bytes' };
    if (range) headers['content-range'] = `bytes ${start}-${end}/${payload.length}`;
    res.writeHead(range ? 206 : 200, headers);
    const send = () => res.end(payload.subarray(start, end + 1));
    if (hasPieces) return send();
    res.flushHeaders();
    pending.add(send);
    res.on('close', () => pending.delete(send));
    return;
  }
  res.writeHead(404).end();
});
await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + fixture.address().port;

let hub;
try {
  hub = await bootHub({ label: 'play-warm-recovery', profiles: [profile],
    env: { GATEWAY: 'http', TORR_URL: origin, FRAMEXTV_API: origin, ADDON_ALLOW_PRIVATE: '1', PLAY_TOTAL_BUDGET_MS: '3500',
      DEBRID_ENABLED: '0', PLAY_PREROLL_MS: '500', PLAY_PREROLL_LIVE_MS: '500',
      ...(browserMpeg2 ? { FFPROBE_BIN: '/missing-fixture-ffprobe' } : {}) },
    seedFiles: { 'addons.json': { addons: [{ id: 'framextv', native: true, enabled: false },
      { id: 'fixture.swarm', enabled: true, url: origin + '/manifest.json' }] } } });
  const pref = await hub.post('/app/v1/prefs', { profile: profile.id, quality: 'highest', qualityCap: '4k' });
  assert.equal(pref.status, 200, pref.text);
  const watch = { identity, profile: profile.id, type: 'series', season: 1, episode: 1,
    container: browserMpeg2 ? 'mp4' : 'any', positionMs: avi ? 900 : 0,
    ...(browserMpeg2 ? { nativeHls: true, codecs: ['h264'] } : {}) };
  const first = await hub.post('/app/v1/play', watch);
  assert.equal(first.status, 503, first.text);
  assert.equal(first.json.warming, true, first.text);
  assert.ok(engineReads > 0, 'the engine opened a read for the requested episode');

  hasPieces = true;
  for (const send of pending) send();
  // The first 503 planted a warming memo that replays its own body until retryAfterMs elapses, while the
  // episode itself became ready the moment these pieces flushed. Press again on the memo's own schedule
  // until the hub answers definitively — a replayed 503 is no longer a verdict about the copy.
  let recovered;
  for (let attempt = 0; ; attempt++) {
    recovered = await hub.post('/app/v1/play', watch);
    if (!recovered.json?.warming || attempt >= 40) break;
    await wait(Math.max(300, Number(recovered.json.retryAfterMs) || 1000));
  }
  assert.equal(recovered.status, 200, recovered.text);
  assert.equal(recovered.json.picked.band, '720p', '4K is a ceiling and an available 720p copy can play');
  assert.equal(recovered.json.episode.episode, 1);
  if (realVideo) {
    assert.equal(recovered.json.container, 'mp4', recovered.text);
    assert.equal(recovered.json.remux?.video, 'libx264');
    assert.equal(recovered.json.remux?.audio, 'aac');
    assert.equal(recovered.json.remux?.startMs, watch.positionMs);
    if (avi) assert.equal(new URL(recovered.json.url).searchParams.get('start'), String(watch.positionMs));
    const data = await fetchRaw(recovered.json.url, { Range: 'bytes=0-' });
    assert.equal(data.status, 200, data.body.toString('utf8', 0, 300));
    assert.equal(data.body.toString('ascii', 4, 8), 'ftyp');
    const frame = spawnSync(ffmpeg, ['-v', 'error', '-i', 'pipe:0', '-frames:v', '1',
      '-progress', 'pipe:1', '-f', 'null', '-'], { input: data.body, encoding: 'utf8' });
    assert.equal(frame.status, 0, frame.stderr);
    assert.match(frame.stdout, /^frame=1$/m);
    if (browserMpeg2) {
      assert.equal(new URL(recovered.json.url).searchParams.get('linear'), '1');
      const tracks = spawnSync(ffmpeg,
        ['-hide_banner', '-i', 'pipe:0', '-t', '0', '-f', 'null', '-'],
        { input: data.body, encoding: 'utf8' });
      assert.equal(tracks.status, 0, String(tracks.error || tracks.stderr));
      const inputTracks = tracks.stderr.split('Output #')[0];
      assert.match(inputTracks, /Video: h264/);
      assert.match(inputTracks, /Audio: aac/);
    }
  } else {
    const data = await fetchRaw(recovered.json.url, { Range: 'bytes=0-255' });
    assert.equal(data.status, 206, data.body.toString('utf8', 0, 300));
    assert.deepEqual(data.body, payload.subarray(0, 256));
  }
  console.log('PLAY WARM RECOVERY OK — one Play session waits for a cold 720p episode under the 4K cap'
    + (avi ? ' and decodes remuxed AVI from the saved position'
      : browserMpeg2 ? ' and produces H.264/AAC from unprobed MPEG-2 for the browser' : ''));
} finally {
  if (hub) await hub.close();
  fixture.closeAllConnections();
  await new Promise((resolve) => fixture.close(resolve));
}
