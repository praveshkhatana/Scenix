import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootHub, fetchRaw } from './_hub.mjs';

const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
const ffprobe = process.env.FFPROBE_BIN || 'ffprobe';
const probeAvailable = spawnSync(ffprobe, ['-version']).status === 0;
if (spawnSync(ffmpeg, ['-version']).status !== 0) {
  console.log('HLS source integration test skipped because FFmpeg is unavailable');
  process.exit(0);
}
const directory = await mkdtemp(join(tmpdir(), 'scenix-hls-play-'));
const media = spawnSync(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi',
  '-i', 'testsrc2=size=160x90:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440',
  '-f', 'lavfi', '-i', 'sine=frequency=880', '-t', '3', '-c:v', 'libx264', '-c:a', 'aac',
  '-map', '0:v', '-map', '1:a', '-map', '2:a', '-metadata:s:a:0', 'language=eng',
  '-metadata:s:a:1', 'language=hin',
  '-f', 'mpegts', join(directory, 'movie.ts')]);
assert.equal(media.status, 0, media.stderr?.toString());
const segment = await readFile(join(directory, 'movie.ts'));
const identity = 'imdb:tt34498564';
const requests = [];
const openings = [];
const requestedProviders = [];
let hub;
const upstream = http.createServer((req, res) => {
  const at = new URL(req.url, upstreamOrigin);
  requests.push(at.pathname);
  if (at.pathname.endsWith('.m3u8')) {
    openings.push(at.pathname);
    const next = at.pathname.startsWith('/bad') ? 'bad.jpg' : 'movie.jpg';
    res.setHeader('content-type', 'application/vnd.apple.mpegurl');
    return res.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXT-X-MEDIA-SEQUENCE:1\n'
      + '#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:3,\nmovie.jpg\n#EXTINF:3,\n' + next + '\n#EXT-X-ENDLIST\n');
  }
  if (at.pathname.endsWith('.jpg')) {
    res.setHeader('content-type', 'image/jpeg');
    if (at.pathname === '/bad.jpg') {
      return setTimeout(() => {
        openings.push('broken reply');
        res.end(Buffer.alloc(512, 0xff));
      }, 300);
    }
    return res.end(segment);
  }
  res.setHeader('content-type', 'application/json');
  if (at.pathname === '/manifest.json') {
    return res.end(JSON.stringify({ id: 'fixture.meta', name: 'Fixture metadata', version: '1.0.0',
      types: ['movie'], resources: ['meta'], catalogs: [] }));
  }
  if (at.pathname === '/meta/movie/tt34498564.json') {
    return res.end(JSON.stringify({ meta: { id: 'tt34498564', name: 'The Vvaan', type: 'movie' } }));
  }
  if (at.pathname === '/api/stream') {
    const native = at.searchParams.get('id') === '1384514';
    const provider = at.searchParams.get('provider');
    if (provider) requestedProviders.push(provider);
    if (provider === 'backup') {
      return res.end(JSON.stringify({ provider, imdbId: 'tt34498564', sources:
        [{ url: upstreamOrigin + '/working.m3u8', server: '2 Working (Hindi)', quality: '720p', type: 'hls' }] }));
    }
    if (provider === 'unrelated') {
      return res.end(JSON.stringify({ provider, imdbId: 'tt7654321', sources:
        [{ url: upstreamOrigin + '/unrelated.m3u8', server: 'Unrelated', quality: '1080p', type: 'hls' }] }));
    }
    return res.end(JSON.stringify({ provider: 'main', imdbId: 'tt34498564',
      alternates: native ? ['backup', 'unrelated', 'over-limit'] : [], sources: native
        ? [{ url: upstreamOrigin + '/bad.m3u8', server: '1 Broken', quality: '720p', type: 'hls' }] : [] }));
  }
  res.end(JSON.stringify({ id: 1384514, type: 'movie', title: 'The Vvaan', runtime: 0.1 }));
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const upstreamOrigin = 'http://127.0.0.1:' + upstream.address().port;
try {
  hub = await bootHub({
    label: 'hls-source-failover',
    env: { FRAMEXTV_API: upstreamOrigin, SEED_ADDON_URLS: upstreamOrigin + '/manifest.json',
      ADDON_ALLOW_PRIVATE: '1', DEBRID_ENABLED: '0' },
    profiles: [{ id: 'viewer', name: 'Viewer', kind: 'adult', age: 18 },
      { id: 'bilingual', name: 'Bilingual', kind: 'adult', age: 18, prefs: { audioLanguages: ['hin', 'eng'] } }],
    seedFiles: { 'addons.json': { addons: [{ id: 'framextv', native: true, enabled: true }] } },
  });
  const detail = await hub.get('/app/v1/meta/' + encodeURIComponent(identity) + '?profile=viewer&type=movie');
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.sources.length, 2, detail.text);
  assert.ok(!detail.text.includes('_renditionKey'));
  assert.ok(!detail.text.includes('_framexProvider'));
  assert.ok(detail.json.sources.some(({ label }) => label.includes('2 Working')));
  assert.deepEqual(requestedProviders.sort(), ['backup', 'unrelated']);
  const play = await hub.post('/app/v1/play', { identity, profile: 'viewer', container: 'mp4', codecs: ['h264'] });
  assert.equal(play.status, 200, play.text);
  assert.match(play.json.picked.label, /2 Working/);
  assert.deepEqual(play.json.picked.audioLangs, ['hin']);
  assert.equal(play.json.mode, 'hls-remux');
  assert.ok(play.json.tried.some((reason) => reason.includes('1 Broken') && reason.includes('playable video segment')));
  assert.ok(openings.indexOf('/working.m3u8') < openings.indexOf('broken reply'),
    'validated the backup in parallel while the first candidate was still opening');
  assert.ok(requests.includes('/movie.jpg'));
  const got = await fetchRaw(play.json.url, { Range: 'bytes=0-' });
  assert.equal(got.status, 200, got.body.toString('utf8', 0, 300));
  assert.equal(got.body.toString('ascii', 4, 8), 'ftyp');
  const output = join(directory, 'out.mp4');
  await writeFile(output, got.body);
  const frame = spawnSync(ffmpeg, ['-loglevel', 'error', '-i', output,
    '-frames:v', '1', '-progress', 'pipe:1', '-f', 'null', '-'], { encoding: 'utf8' });
  assert.equal(frame.status, 0, frame.stderr);
  assert.match(frame.stdout, /^frame=1$/m);
  const failedOpenings = requests.filter((path) => path === '/bad.jpg').length;
  const native = await hub.post('/app/v1/play', { identity, profile: 'viewer', container: 'any' });
  assert.equal(native.status, 200, native.text);
  assert.equal(native.json.kind, 'hls', native.text);
  assert.equal(native.json.mode, 'hls-source', native.text);
  assert.match(native.json.picked.label, /2 Working/);
  assert.equal(requests.filter((path) => path === '/bad.jpg').length, failedOpenings,
    'a retry can reach other sources without reopening the recently failed segment');
  for (const route of ['/app/v1/play', '/app/v1/switch']) {
    const safari = await hub.post(route, { identity, profile: 'viewer', container: 'mp4', nativeHls: true });
    assert.equal(safari.status, 200, safari.text);
    assert.equal(safari.json.mode, 'hls-source', safari.text);
    assert.equal(safari.json.container, 'hls', safari.text);
    assert.match(safari.json.picked.label, /2 Working/);
  }
  const manifest = await fetchRaw(native.json.url);
  assert.equal(manifest.headers['content-type'], 'application/vnd.apple.mpegurl');
  const lines = manifest.body.toString('utf8').trim().split('\n');
  assert.ok(lines.includes('#EXT-X-TARGETDURATION:3'));
  assert.ok(lines.includes('#EXT-X-MEDIA-SEQUENCE:1'));
  assert.ok(lines.includes('#EXT-X-PLAYLIST-TYPE:VOD'));
  assert.equal(lines.at(-1), '#EXT-X-ENDLIST');
  const path = lines.find((line) => line.endsWith('.ts'));
  const transported = await fetchRaw(new URL(path, native.json.url).href);
  assert.equal(transported.headers['content-type'], 'video/mp2t');
  assert.deepEqual(transported.body, segment);
  if (probeAvailable) {
    for (const client of [{ container: 'mp4' }, { container: 'any' }, { container: 'mp4', nativeHls: true }]) {
      const requested = await hub.post('/app/v1/play', { identity, profile: 'bilingual', ...client });
      assert.equal(requested.status, 200, requested.text);
      assert.equal(requested.json.mode, 'hls-remux');
      const selected = requested.json.audioTracks.find((track) => track.id === requested.json.selectedAudio);
      assert.equal(selected?.language, 'hin', requested.text);
      const stream = await fetchRaw(requested.json.url);
      assert.equal(stream.status, 200, stream.body.toString('utf8', 0, 250));
      const verified = join(directory, 'selected.mp4');
      await writeFile(verified, stream.body);
      const audio = spawnSync(ffprobe, ['-v', 'error', '-select_streams', 'a', '-show_entries',
        'stream_tags=language', '-of', 'json', verified], { encoding: 'utf8' });
      assert.equal(audio.status, 0, audio.stderr);
      assert.deepEqual(JSON.parse(audio.stdout).streams.map((track) => track.tags.language), ['hin']);
    }
    const restored = await hub.post('/app/v1/switch', {
      identity, profile: 'bilingual', container: 'any', audio: 'en', source: { id: native.json.picked.id },
    });
    assert.equal(restored.status, 200, restored.text);
    assert.equal(restored.json.mode, 'hls-source');
    assert.equal(restored.json.audioTracks.find((track) => track.id === restored.json.selectedAudio)?.language, 'eng');
    console.log('HLS AUDIO OK — Hindi-first remux sent only the Hindi track and explicit English restored direct HLS');
  }
  console.log('HLS SOURCE OK — both client types skip failed opening segments, browser MP4 decodes a frame');
} finally {
  if (hub) await hub.close();
  await new Promise((resolve) => upstream.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
