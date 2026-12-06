#!/usr/bin/env node
/*
 * task-22: a pinned resolution keeps its picture and borrows its sound.
 *
 * The owner's ruling, verbatim: "user can select any resolution they want. in your example case 1080p but
 * his preferred audio (hindi) is in 720p then 1080p only there to play video and 720p will play audio…
 * correct way is to stream Audio only from that source to avoid double/heavy load on bandwidth."
 *
 * So three things must be true at once, and this gate presses them against a live hub rather than reading
 * the ranking table:
 *   1. the picture stays at the pinned band — no silent drop to wherever the language lives;
 *   2. the sound comes from the other copy, and the mix maps ONE video stream (the picture's) plus audio
 *      from the donor input, which is the bandwidth claim made physical;
 *   3. when pairing is impossible the answer says why, and the band still does not move.
 *
 * Two small real files are cut with ffmpeg at start (this box has ffmpeg and no ffprobe, so every probe
 * along the path abstains — which is exactly the honest-unknown case, and nothing here depends on a probe
 * having read a language tag). The title's two copies differ ONLY in the band their names state and which
 * one claims Hindi, so a failure can only come from the seat choice or the mix, not from size or peers.
 */
import { bootHub, die, finish } from './_hub.mjs';
import assert from 'node:assert';
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const remux = require('../core/remux');

const ID = 'imdb:tt0000010';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-mix-'));
const children = [];

function mediaFile(name, width, height, lang) {
  const file = path.join(TMP, name);
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc=size=${width}x${height}:rate=8:duration=60`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=60',
    '-c:v', 'mpeg4', '-q:v', '8', '-c:a', 'aac', '-b:a', '64k',
    '-metadata:s:a:0', `language=${lang}`, '-shortest', file], { encoding: 'utf8' });
  if (r.status !== 0) die(`fixture media (${name}): ` + (r.stderr || '').slice(0, 300));
  return file;
}

/** A range-capable static server, because the hub and ffmpeg both ask for byte windows of these files. */
function startFiles(files) {
  const server = http.createServer((req, res) => {
    const file = files[decodeURIComponent(new URL(req.url, 'http://x').pathname)];
    if (!file) { res.writeHead(404); res.end(); return; }
    const buf = fs.readFileSync(file);
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (range) {
      const from = Number(range[1]);
      const to = range[2] ? Number(range[2]) : buf.length - 1;
      res.writeHead(206, {
        'content-range': `bytes ${from}-${to}/${buf.length}`,
        'content-length': to - from + 1,
        'accept-ranges': 'bytes',
      });
      res.end(buf.subarray(from, to + 1));
      return;
    }
    res.writeHead(200, { 'content-length': buf.length, 'accept-ranges': 'bytes' });
    res.end(buf);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      children.push(() => server.close());
      resolve(server.address().port);
    });
  });
}

function startAddon(port) {
  // Two copies of one film, and one title that carries a single copy whose OWN name claims Hindi. The
  // names differ only in band and in which one claims the language, so what wins can only be decided by
  // the pinned level plus the pairing rules — and the second title exists to press a refusal cause that
  // would otherwise never run: a shelf that asserts Hindi but has nothing proving it.
  const PICTURE = {
    name: 'Movie Name (2024)\n1080p WEB-DL x265\n💾 2.6 GB 👤 3000',
    title: 'Movie Name (2024) 1080p WEB-DL x265 💾 2.6 GB 👤 3000',
    url: `http://127.0.0.1:${port}/picture.mkv`,
    videoSize: 2_600_000_000,
    behaviorHints: { filename: 'Movie.Name.2024.1080p.WEB-DL.x265-GRP.mkv' },
  };
  const DONOR = {
    name: 'Movie Name (2024)\n720p HINDI WEB-DL x264\n💾 1.1 GB 👤 800',
    title: 'Movie Name (2024) 720p HINDI WEB-DL x264 💾 1.1 GB 👤 800',
    url: `http://127.0.0.1:${port}/donor.mkv`,
    videoSize: 1_100_000_000,
    behaviorHints: { filename: 'Movie.Name.2024.720p.HINDI.WEB-DL.x264-GRP.mkv' },
  };
  const CLAIMED = {
    name: 'Claimed Name (2024)\n1080p HINDI WEB-DL x265\n💾 2.6 GB 👤 3000',
    title: 'Claimed Name (2024) 1080p HINDI WEB-DL x265 💾 2.6 GB 👤 3000',
    url: `http://127.0.0.1:${port}/picture.mkv`,
    videoSize: 2_600_000_000,
    behaviorHints: { filename: 'Claimed.Name.2024.1080p.HINDI.WEB-DL.x265-GRP.mkv' },
  };
  // Per-title lists, because a third copy on the pairing title would move the very seats groups 2 and 3
  // assert on.
  const BY_ID = { 'imdb:tt0000010': [PICTURE, DONOR], 'imdb:tt0000011': [CLAIMED] };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/manifest.json') {
      return json({ id: 'community.mixfixture', version: '1.0.0', name: 'Fixture mix add-on',
        resources: ['stream'], types: ['movie'], idPrefixes: ['imdb:'] });
    }
    const m = /^\/stream\/(?:movie|series)\/(.+)\.json$/.exec(u.pathname);
    if (m) {
      // The hub asks with the bare id (`tt0000010`) because the manifest declares `idPrefixes`, and a
      // hand-written client may ask with the full one; answer both so the fixture is not the thing failing.
      const asked = decodeURIComponent(m[1]);
      const list = BY_ID[asked] || BY_ID['imdb:' + asked] || [];
      return json({ streams: list });
    }
    return json({ streams: [] });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      children.push(() => server.close());
      resolve(server.address().port);
    });
  });
}

let group = 0;
const ok = (m) => { group++; console.log('  ok  ' + m); };

(async () => {
  if (remux.status().binFound !== true) {
    console.log('AUDIO MIX PINNED BAND — no ffmpeg on this box, skipping (the mix path cannot exist here)');
    finish(0);
    return;
  }

  // Group 1: the bandwidth claim, asserted on the argument list rather than inferred from a comment.
  const args = remux.baseArgs({
    url: 'http://127.0.0.1:9/picture.mkv',
    audioUrl: 'http://127.0.0.1:9/donor.mkv',
    audioOrd: null,
    startMs: 0,
    subIdx: null,
  }, 'copy', 'mp4');
  const maps = args.reduce((acc, a, i) => (a === '-map' ? acc.concat(args[i + 1]) : acc), []);
  const videoMaps = maps.filter((m) => /v/.test(m));
  assert.equal(videoMaps.length, 1, 'a donor mix maps exactly one video stream, got: ' + JSON.stringify(maps));
  assert.deepEqual(videoMaps, ['0:v:0'], 'the only picture mapped is the pinned copy’s, not the donor’s');
  assert.ok(maps.some((m) => m.startsWith('1:')), 'audio comes from the second input (the donor): ' + maps);
  assert.ok(!maps.some((m) => m.startsWith('0:') && /a:/.test(m)),
    'a mixed answer never re-adds the picture copy’s own audio: ' + maps);
  assert.equal(args.filter((a) => a === '-i').length, 2, 'two inputs at most: the film and the sound');
  assert.ok(args.includes('-c:v') && args[args.indexOf('-c:v') + 1] === 'copy',
    'the picture is copied, never re-encoded, so the hub spends bandwidth rather than CPU');
  ok('one picture stream + donor audio: ' + JSON.stringify(maps));

  const files = {
    '/picture.mkv': mediaFile('picture.mkv', 1920, 1080, 'eng'),
    '/donor.mkv': mediaFile('donor.mkv', 1280, 720, 'hin'),
  };
  const filePort = await startFiles(files);
  void filePort;
  const addonPort = await startAddon(filePort);
  const addonsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-mix-addons-')), 'addons.json');
  fs.writeFileSync(addonsFile, JSON.stringify([{
    id: 'community.mixfixture', name: 'Fixture mix add-on',
    url: `http://127.0.0.1:${addonPort}/manifest.json`, enabled: true, priority: 10,
    provenance: { kind: 'manual' },
  }]));

  // Both households are declared, never inherited: one wants Hindi then English, the other wants a
  // language this title has nowhere, which is how the blocked path gets pressed at all.
  const HINDI = 'gate-mix-hindi';
  const SPANISH = 'gate-mix-spanish';
  const hub = await bootHub({
    label: 'audio-mix-pinned-band',
    profiles: [
      { id: HINDI, name: 'Gate Mix Hindi', kind: 'adult', age: 18, languages: [],
        prefs: { audioLanguages: ['hin', 'eng'], qualityCap: '4k', maxSizeGB: 12 } },
      { id: SPANISH, name: 'Gate Mix Spanish', kind: 'adult', age: 18, languages: [],
        prefs: { audioLanguages: ['spa'], qualityCap: '4k', maxSizeGB: 12 } },
    ],
    env: { ADDONS_FILE: addonsFile, ADDON_ALLOW_PRIVATE: '1', PLAY_DEBUG: '1', GATEWAY: 'off' },
  });

  // Bounded, because a cold hub answers 404 for a title whose add-on registry has not resolved yet — the
  // same contention fact quality-tier-press wrote down. Retrying the press is what keeps this gate from
  // reading a warm-up as a ranking decision.
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pressOn = (h, profile, extra = {}, budgetMs = 20000) => pressWith(h, profile, extra, budgetMs);
  const pressWith = async (h, profile, extra, budgetMs) => {
    const t0 = Date.now();
    let answer = null;
    for (;;) {
      answer = await h.post('/app/v1/play', { identity: ID, type: 'movie', profile, ...extra });
      if (answer.status === 200 || Date.now() - t0 > budgetMs) return answer;
      await sleep(400);
    }
  };
  const press = async (profile, extra = {}, budgetMs = 20000) => {
    const t0 = Date.now();
    let answer = null;
    for (;;) {
      answer = await hub.post('/app/v1/play', {
        identity: ID, type: 'movie', profile, ...extra,
      });
      if (answer.status === 200 || Date.now() - t0 > budgetMs) return answer;
      await sleep(400);
    }
  };
  const logLines = async (needle, tries = 40) => {
    for (let i = 0; i < tries; i++) {
      const found = hub.log().split('\n').filter((l) => l.includes(needle));
      if (found.length) return found;
      await new Promise((r) => setTimeout(r, 100));
    }
    return [];
  };

  // Group 2: pinned 1080p, Hindi wanted, Hindi only at 720p. The picture stays put and the sound travels.
  const mixed = await press(HINDI, { quality: '1080p' });
  assert.equal(mixed.status, 200, 'the pinned press played: ' + JSON.stringify(mixed.json).slice(0, 300));
  const picked = mixed.json.picked || {};
  assert.equal(picked.band, '1080p', 'the pinned band kept its picture, got ' + picked.band);
  const q = mixed.json.quality || {};
  assert.equal(q.current, '1080p', 'quality.current states the level actually in use');
  assert.equal(q.asked, '1080p', 'and that it was the viewer’s own choice');
  assert.ok(q.offered && q.offered.length >= 2, 'the other levels stay listed, not hidden: '
    + JSON.stringify(q.offered));
  const mix = mixed.json.audioMix;
  // The duration fit is real machinery, so the fixture has to be honest about it: both copies run the
  // length this title states, or the donor is refused as a different cut before anything else is decided.
  const skipped = hub.log().split('\n').filter((l) => l.includes('AUDIO DONOR SKIP'));
  assert.equal(skipped.length, 0, 'no donor was rejected as a different cut: ' + (skipped[0] || ''));
  assert.ok(mix, 'a donor mix was built at all — the answer carries no audioMix: '
    + JSON.stringify(mixed.json).slice(0, 400) + '\n  log: ' + hub.log().split('\n')
      .filter((l) => /AUDIO|LANG|TIER|QUEUE/.test(l)).slice(-6).join('\n       '));
  assert.equal(mix.language, 'hin', 'the mixed language is the household’s first rung');
  assert.match(String(mix.source || ''), /720p/, 'the sound came from the 720p copy: ' + mix.source);
  assert.ok(q.mixedFrom, 'quality.mixedFrom states the pairing so the sheet can say it out loud');
  assert.equal(q.mixedFrom.band, '720p', 'pairing names the donor’s band: ' + JSON.stringify(q.mixedFrom));
  assert.equal(q.mixedFrom.language, 'hin', 'and the language it supplies');
  assert.equal(mixed.json.remux && mixed.json.remux.mixedAudio, true,
    'the served stream is the mixed one, flagged as such');
  ok(`pinned ${picked.band} picture paired with ${q.mixedFrom.band} ${mix.language} sound`);

  // The log line is what makes a seat decision readable without an argument. PLAY QUEUE itself runs before
  // any mixing, so the pairing gets its own line instead of being retrofitted onto that one.
  const mixLog = await logLines('AUDIO MIX ');
  assert.ok(mixLog.length, 'the press logged the pairing on one line');
  assert.match(mixLog[0], /picture=1080p/, 'naming the band the picture kept: ' + mixLog[0]);
  assert.match(mixLog[0], /sound=720p/, 'and the band the sound came from: ' + mixLog[0]);
  ok('logged: ' + mixLog[0].replace(/^.*AUDIO MIX/, 'AUDIO MIX').slice(0, 150));

  // Group 3: nothing anywhere carries Spanish. The band must NOT move and the answer must say why.
  const blocked = await press(SPANISH, { quality: '1080p' });
  assert.equal(blocked.status, 200, 'an unfulfillable language still plays the pinned level: '
    + JSON.stringify(blocked.json).slice(0, 300));
  assert.equal((blocked.json.picked || {}).band, '1080p',
    'a missing language never moves a pinned band — got ' + (blocked.json.picked || {}).band);
  const bq = blocked.json.quality || {};
  assert.equal(bq.current, '1080p', 'the answer states the level it honoured');
  assert.ok(!bq.mixedFrom, 'no pairing was invented');
  assert.equal(bq.mixBlocked, 'no-donor-for-that-language',
    'and names why the pairing failed instead of going silent: ' + JSON.stringify(bq));
  assert.ok(!blocked.json.audioMix, 'no donor mix is claimed when none was built');
  const blockLog = await logLines('AUDIO MIX BLOCKED');
  assert.ok(blockLog.length && /why=no-donor-for-that-language/.test(blockLog[0]),
    'the refusal is in the log too: ' + (blockLog[0] || '(none)'));
  ok(`blocked pairing stated: ${bq.mixBlocked} at ${bq.current}`);

  // Group 4: the same household under `auto` keeps auto’s freedom — the pairing rule is not a pin.
  const auto = await press(HINDI, { quality: 'auto' });
  assert.equal(auto.status, 200, 'auto still plays: ' + JSON.stringify(auto.json).slice(0, 300));
  const aq = auto.json.quality || {};
  assert.equal(aq.auto, true, 'auto is still reported as auto');
  assert.ok(aq.current == null || aq.current === (auto.json.picked || {}).band,
    'whatever auto chose is what it says it chose: ' + JSON.stringify(aq).slice(0, 200));
  ok('auto unaffected by the pairing rule (' + ((auto.json.picked || {}).band || '?') + ')');

  // Group 6: the same title on a hub that cannot mix at all. The owner asked that this case look
  // different on screen, so the reason must be the binary — not "no Hindi exists", which blames the
  // shelf, and not a band that quietly moved. Files were cut with the real ffmpeg; only the hub's
  // lookup is pointed at a missing binary.
  // Group 7: a copy whose own name asserts the language, on a box that cannot read the file to check. The
  // answer must not pretend Hindi arrived, must not demote the picture looking for it, and must say that
  // the claim is unproven rather than blaming the shelf. This is the second of the four refusal causes
  // being pressed live; the third (`handed-to-device-engine`) needs a client-torrent handoff, which this
  // fixture runs with GATEWAY=off on purpose, so it stays unpressed here and is named as such below.
  const claimed = await pressOn(hub, HINDI, { quality: '1080p', identity: 'imdb:tt0000011' });
  assert.equal(claimed.status, 200, 'the single claimed-Hindi copy still plays at the pinned level: '
    + JSON.stringify(claimed.json).slice(0, 300));
  assert.equal((claimed.json.picked || {}).band, '1080p',
    'no demotion while hunting an unproven claim: ' + (claimed.json.picked || {}).band);
  const cq = claimed.json.quality || {};
  assert.equal(cq.mixBlocked, 'claimed-not-proven',
    'the refusal names the honest cause: ' + JSON.stringify(cq));
  assert.ok(!cq.mixedFrom && !claimed.json.audioMix, 'no pairing is invented for a copy that may already have it');
  const claimLog = hub.log().split('\n').filter((l) => /AUDIO MIX BLOCKED/.test(l)
    && l.includes('claimed-not-proven'));
  assert.ok(claimLog.length, 'and the log carries the same token');
  ok(`unproven language claim refused with ${cq.mixBlocked} at ${cq.current}`);

  await hub.close();
  const bare = await bootHub({
    label: 'audio-mix-no-binary',
    profiles: [{ id: HINDI, name: 'Gate Mix Hindi', kind: 'adult', age: 18, languages: [],
      prefs: { audioLanguages: ['hin', 'eng'], qualityCap: '4k', maxSizeGB: 12 } }],
    env: { ADDONS_FILE: addonsFile, ADDON_ALLOW_PRIVATE: '1', PLAY_DEBUG: '1', GATEWAY: 'off',
      FFMPEG_BIN: path.join(TMP, 'definitely-not-ffmpeg') },
  });
  const noBin = await pressOn(bare, HINDI, { quality: '1080p' });
  assert.equal(noBin.status, 200, 'a hub without the mix binary still plays the pinned copy: '
    + JSON.stringify(noBin.json).slice(0, 300));
  assert.equal((noBin.json.picked || {}).band, '1080p',
    'still no band movement when mixing is impossible: ' + (noBin.json.picked || {}).band);
  const nq = noBin.json.quality || {};
  assert.equal(nq.mixBlocked, 'no-mix-binary',
    'and the refusal names the missing tool rather than blaming the shelf: ' + JSON.stringify(nq));
  assert.ok(!noBin.json.audioMix, 'no mix is claimed when nothing could mix it');
  const bareLog = bare.log().split('\n').filter((l) => l.includes('AUDIO MIX BLOCKED'));
  assert.ok(bareLog.length && /why=no-mix-binary/.test(bareLog[0]),
    'the log states the same cause: ' + (bareLog[0] || '(none)'));
  ok(`no-binary hub refused with ${nq.mixBlocked} and kept ${nq.current}`);

  await bare.close();
  for (const close of children) close();
  console.log(`AUDIO MIX PINNED BAND OK — ${group} groups: pinned band kept, sound paired from the`
    + ` donor copy, one video stream in the mix, refusal named instead of a silent drop`);
  finish(0);
})().catch((e) => {
  for (const close of children) { try { close(); } catch (err) { /* already down */ } }
  die(e.message + '\n' + (e.stack || ''));
});
