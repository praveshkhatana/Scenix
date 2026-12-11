import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bootHub, fetchRaw, ROOT } from './_hub.mjs';

const temp = await mkdtemp(path.join(os.tmpdir(), 'scenix-opaque-stream-'));
// The hub honours FFMPEG_BIN; FFMPEG_PATH stays accepted for older checkouts. When neither encodes, the
// delivery, probe and racing checks below still run against a synthesized mp4 and only the decode step
// is skipped loudly.
const ffmpegBin = process.env.FFMPEG_BIN || process.env.FFMPEG_PATH || 'ffmpeg';
let ffmpegWorks = false;
try { ffmpegWorks = spawnSync(ffmpegBin, ['-version']).status === 0; } catch { ffmpegWorks = false; }
const series = 'tt1239879';
const identity = `imdb:${series}`;
const title = 'Opaque Fixture';
const referer = 'https://viewer.example/';
const events = [];
const origin = http.createServer();
let hub;
try {
  const media = path.join(temp, 'episode.mp4');
  if (ffmpegWorks) {
    const gen = spawnSync(ffmpegBin, [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=15', '-t', '1',
      '-c:v', 'libx264', '-movflags', '+faststart', media,
    ], { encoding: 'utf8' });
    assert.equal(gen.status, 0, gen.stderr || gen.error?.message);
  } else {
    // Stand in with a structurally valid mp4 so the delivery, probe and racing checks below still measure
    // the real code path — only the decode step needs the encoder.
    const { writeSampleMp4 } = await import(pathToFileURL(path.join(ROOT, 'scripts', 'make-sample-media.mjs')).href);
    writeSampleMp4(media, { kb: 96 });
  }
  const video = await readFile(media);
  // Resolve a fixture hostname through the normal pinned transport with private add-ons enabled.
  const dnsFixture = path.join(temp, 'dns.cjs');
  await writeFile(dnsFixture, `const dns = require('node:dns').promises;
const lookup = dns.lookup.bind(dns);
dns.lookup = (host, options) => host === 'media.example' && options?.all
  ? Promise.resolve([{ address: '127.0.0.1', family: 4 }]) : lookup(host, options);
require(${JSON.stringify(path.join(ROOT, 'hub/core/introdb.js'))}).introFor = async () => null;
`);

  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  const port = origin.address().port;
  const base = `http://media.example:${port}`;
  const stream = (name, url, hints) => ({ name, url: base + url, behaviorHints: hints });
  origin.on('request', (req, res) => {
    // The hub percent-encodes colons on the wire (`tt1239879%3A1%3A1`), so routes match on the decoded
    // pathname. Matching the encoded form turned every episode stream into a 404, and the addon host's
    // failure cooldown then took every later fetch down with it.
    const pathname = decodeURIComponent(new URL(req.url, base).pathname);
    console.log('[origin] ' + req.method + ' ' + req.url);
    const json = data => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    if (pathname === '/manifest.json') {
      return json({ id: 'fixture.opaque-stream', version: '1.0.0', name: title,
        resources: ['meta', 'stream'], types: ['series'], catalogs: [] });
    }
    if (pathname === `/meta/series/${series}.json`) {
      return json({ meta: { id: series, type: 'series', name: title, videos: [
        { id: `${series}:1:1`, season: 1, episode: 1, title: 'First episode' },
        { id: `${series}:1:2`, season: 1, episode: 2, title: 'Second episode' },
      ] } });
    }
    if (pathname === `/stream/series/${series}:1:1.json`) {
      return json({ streams: [
        stream('1080p', '/slow'),
        stream('1080p', '/wrong-episode'),
        stream('1080p', '/fake-mp4'),
        stream('480p', '/resolve', { proxyHeaders: { request: { Referer: referer } } }),
        { name: '2160p', externalUrl: base + '/external.mp4' },
      ] });
    }
    if (pathname === '/slow') {
      events.push('slow started');
      const timer = setTimeout(() => {
        events.push('slow replied');
        res.writeHead(502).end();
      }, 1800);
      res.once('close', () => clearTimeout(timer));
      return;
    }
    if (pathname === '/fake-mp4') {
      return res.writeHead(200, { 'content-type': 'video/mp4' }).end('<html>Unavailable</html>');
    }
    if (pathname === '/resolve') {
      events.push('resolved');
      if (req.headers.referer !== referer) return res.writeHead(403).end();
      return res.writeHead(302, { location: '/bytes.mp4' }).end();
    }
    if (pathname === '/bytes.mp4' || pathname === '/wrong-episode' || pathname === '/external.mp4') {
      if (pathname === '/external.mp4') events.push('external fetched');
      if (pathname === '/bytes.mp4' && req.headers.referer !== referer) return res.writeHead(403).end();
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      const first = Number(range?.[1] || 0);
      const last = Math.min(Number(range?.[2] || video.length - 1), video.length - 1);
      const episode = pathname === '/wrong-episode' ? '02' : '01';
      const headers = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes',
        'content-disposition': `attachment; filename="Opaque.Fixture.S01E${episode}.mp4"`,
        'content-length': last - first + 1 };
      if (range) headers['content-range'] = `bytes ${first}-${last}/${video.length}`;
      return res.writeHead(range ? 206 : 200, headers).end(video.subarray(first, last + 1));
    }
    return res.writeHead(404).end();
  });

  for (const container of ['any', 'mp4']) {
    events.length = 0;
    hub = await bootHub({
      label: 'play-opaque-addon-url',
      env: { ADDON_ALLOW_PRIVATE: '1', PROBE_ENABLED: '1', DEBRID_ENABLED: '0', FRAMEXTV_ENABLED: '0',
        SEED_ADDON_URLS: '', NODE_OPTIONS: `--require=${dnsFixture}` },
      profiles: [{ id: 'viewer', name: 'Viewer', kind: 'adult', age: 18 }],
      seedFiles: {
        'addons.json': { addons: [
          { id: 'framextv', native: true, enabled: false },
          { id: 'fixture.opaque-stream', enabled: true, url: `${base}/manifest.json` },
        ] },
        'settings.json': { playback: { bufferDirect: false } },
      },
    });
    const play = await hub.post('/app/v1/play', {
      identity, type: 'series', season: 1, episode: 1, profile: 'viewer', codecs: ['h264'], container,
    });
    assert.equal(play.status, 200, play.text);
    assert.equal(play.json.picked.quality, '480p', play.text);
    assert.equal(play.json.probe.mediaFormat, 'mp4', play.text);
    assert.ok(events.includes('slow started'), 'the preferred copy was checked concurrently');
    assert.ok(!events.includes('slow replied'), 'the working copy did not wait on the failed copy');
    assert.ok(!events.includes('external fetched'), 'externalUrl remains a service link');
    const delivered = await fetchRaw(play.json.url, { Range: 'bytes=0-' });
    assert.equal(delivered.status, 206);
    assert.deepEqual(delivered.body, video);
    if (ffmpegWorks) {
      const decode = spawnSync(ffmpegBin, ['-v', 'error', '-i', 'pipe:0',
        '-frames:v', '1', '-progress', 'pipe:1', '-f', 'null', '-'], { input: delivered.body, encoding: 'utf8' });
      assert.equal(decode.status, 0, decode.stderr);
      assert.match(decode.stdout, /^frame=1$/m);
    }
    await hub.close();
    hub = null;
  }
  if (!ffmpegWorks) {
    console.log('SKIP play-opaque-addon-url — ffmpeg decode check skipped (' + ffmpegBin
      + ' is not runnable here), set FFMPEG_BIN/FFPROBE_BIN to run this check');
  }
  console.log('OPAQUE ADDON URL OK — cold native and browser playback delivered the fallback'
    + (ffmpegWorks ? ' and decoded it' : ' (delivery verified byte-for-byte, decode skipped)'));
} finally {
  if (hub) await hub.close();
  origin.closeAllConnections();
  await new Promise(resolve => origin.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
