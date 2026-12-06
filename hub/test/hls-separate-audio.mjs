import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import http from 'node:http';
import { promisify } from 'node:util';
import { bootHub, fetchRaw } from './_hub.mjs';

const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
if (spawnSync(ffmpeg, ['-version']).status !== 0) {
  console.log('Separate HLS audio integration test skipped because FFmpeg is unavailable');
  process.exit(0);
}

const identity = 'imdb:tt15047880';
const payloads = new Map();
for (const [name, source, codec] of [
  ['picture', 'testsrc2=size=160x90:rate=24', ['-c:v', 'libx264']],
  ['english', 'sine=frequency=440', ['-c:a', 'aac', '-metadata:s:a:0', 'language=eng']],
  ['hindi', 'sine=frequency=880', ['-c:a', 'aac', '-metadata:s:a:0', 'language=hin']],
]) {
  const encoded = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', source,
    '-t', '3', ...codec, '-f', 'mpegts', 'pipe:1']);
  assert.equal(encoded.status, 0, encoded.stderr.toString());
  payloads.set(name, encoded.stdout);
}

const requests = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, origin);
  requests.push(url.pathname);
  if (url.pathname === '/master.m3u8') {
    return res.end('#EXTM3U\n#EXT-X-VERSION:6\n'
      + '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="langs",LANGUAGE="en",NAME="English, Stereo",DEFAULT=YES,URI="english.m3u8?secret=fixture"\n'
      + '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="langs",LANGUAGE="hi",NAME="Hindi",DEFAULT=NO,URI="hindi.m3u8?secret=fixture"\n'
      + '#EXT-X-STREAM-INF:BANDWIDTH=550000,RESOLUTION=320x180,CODECS="avc1.640014,mp4a.40.2",AUDIO="langs"\n'
      + 'too-tall.m3u8?secret=fixture\n'
      + '#EXT-X-STREAM-INF:BANDWIDTH=280000,RESOLUTION=160x90,CODECS="avc1.64000a,mp4a.40.2",AUDIO="langs"\n'
      + 'picture.m3u8?secret=fixture\n');
  }
  const match = /^\/(picture|english|hindi)\.(m3u8|ts)$/.exec(url.pathname);
  if (match) {
    assert.equal(url.searchParams.get('secret'), 'fixture');
    return res.end(match[2] === 'm3u8'
      ? '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\n'
        + match[1] + '.ts?secret=fixture\n#EXT-X-ENDLIST\n'
      : payloads.get(match[1]));
  }
  if (url.pathname === '/api/stream') {
    return res.end(JSON.stringify({ imdbId: 'tt15047880', sources: [
      { url: origin + '/master.m3u8', server: 'Separate audio', quality: 'Auto', type: 'hls' },
    ] }));
  }
  if (url.pathname === '/manifest.json') {
    return res.end(JSON.stringify({ id: 'fixture.meta', name: 'Fixture Metadata',
      version: '1.0.0', types: ['movie'], resources: ['meta'], catalogs: [] }));
  }
  if (url.pathname === '/meta/movie/tt15047880.json') {
    return res.end(JSON.stringify({ meta: { id: 'tt15047880', name: 'Disclosure Day', type: 'movie' } }));
  }
  res.end(JSON.stringify({ id: 1275779, type: 'movie', title: 'Disclosure Day', runtime: 0.05 }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
let hub;
try {
  hub = await bootHub({ label: 'hls-separate-audio',
    env: { FRAMEXTV_API: origin, SEED_ADDON_URLS: origin + '/manifest.json', ADDON_ALLOW_PRIVATE: '1' },
    profiles: [{ id: 'viewer', kind: 'adult', age: 18, name: 'Viewer', prefs: { audioLanguages: ['hin', 'eng'] } }],
    seedFiles: { 'addons.json': { addons: [{ id: 'framextv', native: true, enabled: true }] } },
  });
  const play = async (audio) => {
    const result = await hub.post('/app/v1/play', { identity, profile: 'viewer', container: 'mp4',
      nativeHls: true, audio, displayMaxHeight: 90 });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.mode, 'hls-source', result.text);
    assert.equal(result.json.remuxed, false);
    assert.equal(result.json.audioTracks.find((t) => t.id === result.json.selectedAudio)?.language, audio || 'hin');
    assert.deepEqual(result.json.audioTracks.map((t) => t.language), ['eng', 'hin']);
    return result.json;
  };
  const selected = await play();
  assert.ok(requests.includes('/hindi.m3u8'));
  assert.ok(!requests.includes('/too-tall.m3u8'), 'variant above display height must not be opened');
  assert.ok(!requests.includes('/english.m3u8'), 'unused audio must not increase startup work');
  const master = (await fetchRaw(selected.url)).body.toString('utf8');
  assert.match(master, /LANGUAGE="hin",DEFAULT=YES/);
  assert.match(master, /LANGUAGE="eng",DEFAULT=NO/);
  assert.match(master, /NAME="English, Stereo"/);
  assert.doesNotMatch(master, /fixture|secret|http:/);
  const video = master.split('\n').find((line) => /^\/.*r0\.m3u8$/.test(line));
  const audio = master.split('\n').filter((line) => line.startsWith('#EXT-X-MEDIA:'))
    .map((line) => line.match(/URI="([^"]+)"/)[1]);
  for (const [path, original] of [[video, 'picture'], [audio[1], 'hindi'], [audio[0], 'english']]) {
    const playlist = await fetchRaw(new URL(path, selected.url).href);
    assert.equal(playlist.status, 200);
    const list = playlist.body.toString('utf8');
    assert.doesNotMatch(list, /fixture|secret|http:/);
    const segment = list.split('\n').find((line) => line.endsWith('.ts'));
    const result = await fetchRaw(new URL(segment, selected.url).href);
    assert.deepEqual(result.body, payloads.get(original));
  }
  const decoded = await promisify(execFile)(ffmpeg, ['-loglevel', 'error', '-i', selected.url,
    '-frames:v', '1', '-progress', 'pipe:1', '-f', 'null', '-']);
  assert.match(decoded.stdout, /^frame=1$/m);
  const english = await play('eng');
  assert.match((await fetchRaw(english.url)).body.toString('utf8'), /LANGUAGE="eng",DEFAULT=YES/);
  console.log('SEPARATE HLS AUDIO OK — Safari selects Hindi on the signed relay and can open English on demand');
} finally {
  if (hub) await hub.close();
  await new Promise((resolve) => server.close(resolve));
}
