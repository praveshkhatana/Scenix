import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootHub, fetchRaw } from './_hub.mjs';

const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
if (spawnSync(ffmpeg, ['-version']).status !== 0) {
  console.log('Adaptive master integration test skipped because FFmpeg is unavailable');
  process.exit(0);
}

const directory = await mkdtemp(join(tmpdir(), 'scenix-adaptive-master-'));
const lower = '160x90';
const higher = '320x180';
const identity = 'imdb:tt34498564';
const segments = {};
for (const [name, resolution] of [['low', lower], ['high', higher]]) {
  const file = join(directory, name + '.ts');
  const encoded = spawnSync(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${resolution}:rate=24`,
    '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '3', '-c:v', 'libx264', '-c:a', 'aac',
    '-metadata:s:a:0', 'language=eng', '-f', 'mpegts', file], { encoding: 'utf8' });
  assert.equal(encoded.status, 0, encoded.stderr);
  segments[name] = await readFile(file);
}

let aligned = true;
const server = http.createServer((req, res) => {
  const part = new URL(req.url, origin).pathname;
  if (part === '/master.m3u8') {
    return res.end('#EXTM3U\n#EXT-X-INDEPENDENT-SEGMENTS\n'
      + `#EXT-X-STREAM-INF:BANDWIDTH=700000,RESOLUTION=${higher},CODECS="avc1.640028,mp4a.40.2"\nhigh.m3u8\n`
      + `#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=${lower},CODECS="avc1.64001e,mp4a.40.2"\nlow.m3u8\n`);
  }
  if (part === '/low.m3u8' || part === '/high.m3u8') {
    const name = part.includes('low') ? 'low' : 'high';
    const duration = name === 'low' || aligned ? 3 : 4;
    return res.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n'
      + `#EXTINF:${duration},\n${name}.ts\n#EXTINF:${duration},\n${name}.ts\n#EXT-X-ENDLIST\n`);
  }
  if (part === '/low.ts' || part === '/high.ts') return res.end(segments[part.slice(1, -3)]);
  if (part === '/api/stream') return res.end(JSON.stringify({ imdbId: 'tt34498564', sources: [
    { url: origin + '/master.m3u8', server: 'Master', quality: 'Auto', type: 'hls' },
  ] }));
  if (part === '/manifest.json') return res.end(JSON.stringify({ id: 'fixture.meta', name: 'Fixture Metadata',
    version: '1.0.0', types: ['movie'], resources: ['meta'], catalogs: [] }));
  if (part === '/meta/movie/tt34498564.json') {
    return res.end(JSON.stringify({ meta: { id: 'tt34498564', name: 'The Vvaan', type: 'movie' } }));
  }
  return res.end(JSON.stringify({ id: 1384514, type: 'movie', title: 'The Vvaan', runtime: 0.1 }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
let hub;
try {
  hub = await bootHub({
    label: 'hls-adaptive-master',
    env: { FRAMEXTV_API: origin, SEED_ADDON_URLS: origin + '/manifest.json', ADDON_ALLOW_PRIVATE: '1' },
    profiles: [{ id: 'viewer', kind: 'adult', age: 18, name: 'Viewer' },
      { id: 'audio', kind: 'adult', age: 18, name: 'Audio', prefs: { audioLanguages: ['eng'] } }],
    seedFiles: { 'addons.json': { addons: [{ id: 'framextv', native: true, enabled: true }] } },
  });
  const play = (options = {}) => hub.post('/app/v1/play', { identity, profile: 'viewer', container: 'any', ...options });
  for (const client of [{}, { container: 'mp4', nativeHls: true }]) {
    const result = await play(client);
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(result.json.adaptive, { variants: [90, 180], initialHeight: 90 });
    const master = (await fetchRaw(result.json.url)).body.toString('utf8');
    assert.match(master, /RESOLUTION=160x90.*\n.*r0\.m3u8\n.*RESOLUTION=320x180.*\n.*r1\.m3u8/);
    const mediaPaths = master.split('\n').filter((line) => line.endsWith('.m3u8'));
    const opened = await Promise.all(mediaPaths.map((path) => fetchRaw(new URL(path, result.json.url).href)));
    for (const [index, media] of opened.entries()) {
      const segment = media.body.toString('utf8').split('\n').find((line) => line.endsWith('.ts'));
      const received = await fetchRaw(new URL(segment, result.json.url).href);
      assert.deepEqual(received.body, segments[index === 0 ? 'low' : 'high']);
      if (index === 1) {
        const file = join(directory, 'upper.ts');
        await writeFile(file, received.body);
        const decoder = spawnSync(ffmpeg, ['-loglevel', 'error', '-i', file, '-frames:v', '1',
          '-progress', 'pipe:1', '-f', 'null', '-'], { encoding: 'utf8' });
        assert.equal(decoder.status, 0, decoder.stderr);
        assert.match(decoder.stdout, /^frame=1$/m);
      }
    }
  }
  const limited = await play({ displayMaxHeight: 90 });
  assert.equal(limited.status, 200, limited.text);
  assert.ok(!limited.json.adaptive);
  const firstManifest = await fetchRaw(limited.json.url);
  const firstMedia = firstManifest.body.toString('utf8').split('\n').find((line) => line.endsWith('.ts'));
  assert.deepEqual((await fetchRaw(new URL(firstMedia, limited.json.url).href)).body, segments.low);
  const preferred = await play({ profile: 'audio' });
  assert.equal(preferred.status, 200, preferred.text);
  assert.ok(!preferred.json.adaptive);
  const progressive = await play({ container: 'mp4' });
  assert.equal(progressive.status, 200, progressive.text);
  assert.equal(progressive.json.mode, 'hls-remux');
  assert.ok(!progressive.json.adaptive);
  aligned = false;
  const unaligned = await play();
  assert.equal(unaligned.status, 200, unaligned.text);
  assert.ok(!unaligned.json.adaptive);
  console.log('ADAPTIVE HLS OK — native and Safari can open a checked lower and higher rendition of the same timeline');
} finally {
  if (hub) await hub.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
