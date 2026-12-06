import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootHub, fetchRaw } from './_hub.mjs';

const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
if (spawnSync(ffmpeg, ['-version']).status !== 0) {
  console.log('REMUX ENGINE HTTP — skipped because ffmpeg is unavailable');
  process.exit(0);
}

const folder = await mkdtemp(join(tmpdir(), 'scenix-remux-engine-'));
let unexpectedReads = 0;
const sink = http.createServer((req, res) => {
  unexpectedReads++;
  res.writeHead(404).end();
});
const head = join(folder, 'progressive.mp4');
const fixture = spawnSync(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi',
  '-i', 'testsrc2=size=160x90:rate=24', '-t', '3', '-c:v', 'libx264', '-movflags', 'faststart', head]);
assert.equal(fixture.status, 0, fixture.stderr?.toString());
const media = await readFile(head);
const good = 'a'.repeat(40);
const nested = 'b'.repeat(40);
const redirected = 'c'.repeat(40);
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => new Promise(resolve => server.close(resolve));
await listen(sink);
const sinkUrl = 'http://127.0.0.1:' + sink.address().port;
const engine = http.createServer((req, res) => {
  if (req.url === '/api/stream/' + redirected + '/0') {
    res.writeHead(302, { Location: sinkUrl + '/other.mp4' }).end();
    return;
  }
  if (req.url === '/api/stream/' + nested + '/0') {
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
    res.end('#EXTM3U\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\n' + sinkUrl + '/child.ts\n#EXT-X-ENDLIST\n');
    return;
  }
  if (req.url !== '/api/stream/' + good + '/0') {
    res.writeHead(404).end();
    return;
  }
  const start = Number(/^bytes=(\d+)-/.exec(req.headers.range || '')?.[1] ?? 0);
  const headers = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': media.length - start };
  if (req.headers.range) headers['content-range'] = `bytes ${start}-${media.length - 1}/${media.length}`;
  res.writeHead(req.headers.range ? 206 : 200, headers);
  res.end(media.subarray(start));
});
await listen(engine);
const engineBase = 'http://127.0.0.1:' + engine.address().port;
let hub;
try {
  hub = await bootHub({
    label: 'remux-engine-http',
    env: { TORR_URL: engineBase, DEBRID_ENABLED: '0', ADDON_ALLOW_PRIVATE: '0' },
  });
  const input = hash => engineBase + '/api/stream/' + hash + '/0';
  const remux = hash => '/app/v1/remux?ap=none&u=' + encodeURIComponent(input(hash));
  const bytes = await fetchRaw(hub.base + remux(good), { Range: 'bytes=0-' });
  assert.equal(bytes.status, 200, bytes.body.toString('utf8', 0, 300));
  assert.match(bytes.headers['content-type'], /^video\/mp4\b/);
  assert.equal(bytes.body.toString('ascii', 4, 8), 'ftyp');
  assert.ok(bytes.body.includes(Buffer.from('moof')) && bytes.body.includes(Buffer.from('mdat')));
  const output = join(folder, 'remux.mp4');
  await writeFile(output, bytes.body);
  const decoded = spawnSync(ffmpeg, [
    '-loglevel', 'error', '-i', output, '-frames:v', '1', '-progress', 'pipe:1', '-f', 'null', '-',
  ], { encoding: 'utf8' });
  assert.equal(decoded.status, 0, decoded.stderr);
  assert.match(decoded.stdout, /^frame=1$/m);
  assert.equal(await hub.get(remux(nested)).then(result => result.status), 502,
    'an engine file cannot turn the remuxer into a playlist client');
  assert.equal(await hub.get(remux(redirected)).then(result => result.status), 502,
    'an engine redirect must stay on that engine origin');
  assert.equal(unexpectedReads, 0, 'neither nested input nor redirect followed to the fixture origin');
  console.log('REMUX ENGINE HTTP OK — real video decoded, nested playlist and off-origin redirect refused');
} finally {
  if (hub) await hub.close();
  await close(engine);
  await close(sink);
  await rm(folder, { recursive: true, force: true });
}
