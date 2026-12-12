import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootHub } from './_hub.mjs';

const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
if (spawnSync(ffmpeg, ['-version']).status !== 0) {
  console.log('BROWSER PLAYBACK — skipped because ffmpeg is unavailable');
  process.exit(0);
}

const tmp = await mkdtemp(join(tmpdir(), 'scenix-browser-playback-'));
let hub;
try {
  const video = 'testsrc2=size=160x90:rate=24';
  const audio = 'sine=frequency=440:sample_rate=48000';
  function makeFixture(name, videoCodec, audioCodec) {
    const made = spawnSync(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', video,
      '-f', 'lavfi', '-i', audio, '-t', '3', '-c:v', videoCodec, '-c:a', audioCodec, join(tmp, name)]);
    assert.equal(made.status, 0, made.stderr?.toString());
  }
  makeFixture('browser-fixture-ts.ts', 'mpeg2video', 'mp2');
  makeFixture('browser-fixture-mp4.mp4', 'libx264', 'aac');

  hub = await bootHub({
    label: 'browser playback',
    env: { MEDIA_DIR: tmp, HUB_TOKEN: '', SEED_ADDON_URLS: '', DEBRID_ENABLED: '0' },
    profiles: [{ id: 'test', name: 'Viewer', kind: 'adult', pinRequired: false }],
    seedFiles: { 'addons.json': { addons: [{ id: 'local-files', native: true, enabled: true }] } },
  });
  const play = (ext, container) => hub.post('/app/v1/play', {
    identity: 'local:browser-fixture-' + ext, profile: 'test', type: 'video', container,
    codecs: container === 'mp4' ? ['h264'] : [],
  });

  const mp4 = await play('mp4', 'mp4');
  assert.equal(mp4.status, 200, mp4.text);
  assert.equal(mp4.json.remuxed, false, 'compatible MP4 plays directly');
  const range = await fetch(mp4.json.url, { headers: { Range: 'bytes=0-15' } });
  assert.equal(range.status, 206, 'a library file can be read from its registered media root');
  assert.equal((await range.arrayBuffer()).byteLength, 16);
  const native = await play('ts', 'any');
  assert.equal(native.status, 200, native.text);
  assert.equal(native.json.remuxed, false, 'native TS is passed through');

  const browser = await play('ts', 'mp4');
  assert.equal(browser.status, 200, browser.text);
  assert.equal(browser.json.remux.video, 'libx264');
  assert.equal(browser.json.remux.audio, 'aac');
  assert.ok(browser.json.durationMs >= 2900, 'the seek bar uses the source duration');
  const stream = await fetch(browser.json.url, { headers: { Range: 'bytes=0-' } });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type'), /^video\/mp4\b/);
  const bytes = Buffer.from(await stream.arrayBuffer());
  assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
  assert.ok(bytes.includes(Buffer.from('moof')), 'the response includes a video fragment');
  const converted = join(tmp, 'converted.mp4');
  await writeFile(converted, bytes);
  const decoded = spawnSync(ffmpeg, ['-loglevel', 'error', '-i', converted, '-frames:v', '1', '-f', 'null', '-']);
  assert.equal(decoded.status, 0, decoded.stderr?.toString());
  console.log('BROWSER PLAYBACK OK — direct MP4, native TS, and browser TS conversion');
} finally {
  if (hub) await hub.close();
  await rm(tmp, { recursive: true, force: true });
}
