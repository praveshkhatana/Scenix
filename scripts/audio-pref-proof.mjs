#!/usr/bin/env node
/*
 * Device proof for the ordered audio preference (PlayerActivity + core/AudioPreference.kt).
 *
 * This is NOT discovered by scripts/test-all.mjs — it has no `check-` prefix on purpose. It needs an
 * attached emulator, an installed debug APK, ffmpeg to cut three clips and a clip server on this host,
 * so it is run by hand and its output pasted into the task record. What it asserts comes
 * from two places that cannot be faked from the test side: the player's own span log (tag
 * ScenixPlayer) and, where the claim is about a message, the rendered view hierarchy from
 * `uiautomator dump`. The clips are reached as `http://127.0.0.1:8123/…` inside the device and carried to
 * this host by `adb reverse`, so no household address ships inside the APK.
 *
 *   node scripts/audio-pref-proof.mjs [--dev emulator-5554] [--apk /tmp/audiopref/ap.apk]
 *                                     [--port 8123] [--regen] [--only 1,2,3,4,5]
 *
 * The media is the point. Three copies of one invented title:
 *   ap-720.mkv   English first AND flagged container-default, Hindi second, Hindi is mono
 *   ap-1080.mkv  Hindi FIRST, English second and still container-default              (Quality step away)
 *   ap-tamil.mkv Tamil only — neither language either household asked for
 * The two-language copies disagree about which number Hindi carries, so any player that remembers a
 * row id or a position across a copy switch plays the wrong language out loud. Hindi being mono makes
 * the claim checkable in the log (`ch=1`) and through a speaker, not only in a tag.
 *
 * The household side is user data, never a constant in this file: fixtures-ap/prefs.json holds
 * ["hin","eng"] and fixtures-ap-eng/prefs.json holds ["eng","hin"] over identical media. Scenario 2
 * runs the same press against the reversed list; if the player had Hindi written into its source, both
 * scenarios would answer the same way and scenario 2 would fail.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const argv = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const DEV = flag('dev', process.env.DEV || 'emulator-5554');
const PKG = flag('pkg', process.env.PKG || 'com.scenix.tv.debug');
const PORT = Number(flag('port', process.env.PORT || 8123));
const ADB = process.env.ADB || '/opt/homebrew/bin/adb';
const FFMPEG = process.env.FFMPEG || '/opt/homebrew/bin/ffmpeg';
const APK = flag('apk', path.join(REPO, 'app/build/outputs/apk/debug/app-debug.apk'));
const CLIP_DIR = process.env.SCENIX_CLIP_DIR || '/tmp/scenix-audio-pref';
// `--only 1,3` runs a subset while iterating. Beware Number(''): an empty option must mean "all", not "0".
const ONLY = (flag('only', '') || '').split(',').map((s) => s.trim()).filter(Boolean)
  .map((s) => Number(s)).filter(Number.isFinite);
const REGEN = argv.includes('--regen');

const sh = (file, args, opts = {}) => {
  try {
    const out = execFileSync(file, args, { encoding: 'utf8', maxBuffer: 64 << 20, ...opts });
    return { ok: true, out: out ?? '' };
  } catch (e) {
    return { ok: false, out: `${e.stdout || ''}${e.stderr || ''}${e.message}` };
  }
};
const adb = (args, opts) => sh(ADB, ['-s', DEV, ...args], opts);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/* ---------------------------------------------------------------- clips ---- */

// language / channel count / container default per stream, spelled the way the fixture answers say it.
const CLIPS = [
  {
    file: 'ap-720.mkv', w: 1280, h: 720,
    tracks: [
      { lang: 'eng', title: 'ENGLISH_TONE', freq: 440, ch: 2, def: true },
      { lang: 'hin', title: 'HINDI_TONE', freq: 880, ch: 1, def: false },
    ],
  },
  {
    file: 'ap-1080.mkv', w: 1920, h: 1080,
    tracks: [
      { lang: 'hin', title: 'HINDI_TONE', freq: 880, ch: 1, def: false },
      { lang: 'eng', title: 'ENGLISH_TONE', freq: 440, ch: 2, def: true },
    ],
  },
  {
    file: 'ap-tamil.mkv', w: 1920, h: 1080,
    tracks: [{ lang: 'tam', title: 'TAMIL_TONE', freq: 660, ch: 2, def: true }],
  },
];

// 45 seconds, not 8: a copy shorter than the player's end-of-file guard (10s) makes every
// resume clamp to zero and the film re-prepare itself a few seconds later, which reads as a
// restarting player in the log even when nothing asked for a restart.
const CLIP_SECS = 45;

function makeClips() {
  fs.mkdirSync(CLIP_DIR, { recursive: true });
  for (const clip of CLIPS) {
    const dest = path.join(CLIP_DIR, clip.file);
    if (fs.existsSync(dest) && !REGEN) continue;
    // Input 0 is the picture; every audio stream gets its own tone generator so each one can be told
    // apart in the log by channel count as well as by the language written on it.
    const args = ['-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `testsrc=size=${clip.w}x${clip.h}:rate=24:duration=${CLIP_SECS}`];
    for (const t of clip.tracks) {
      args.push('-f', 'lavfi', '-i', `sine=frequency=${t.freq}:sample_rate=48000:duration=${CLIP_SECS}`);
    }
    args.push('-map', '0:v');
    clip.tracks.forEach((t, i) => args.push('-map', `${i + 1}:a`));
    args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '34',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k',
      '-metadata:s:v:0', 'language=eng');
    clip.tracks.forEach((t, i) => {
      args.push('-metadata:s:a:' + i, 'language=' + t.lang,
        '-metadata:s:a:' + i, 'title=' + t.title,
        '-ac:a:' + i, String(t.ch),
        '-disposition:a:' + i, t.def ? 'default' : '0');
    });
    args.push('-f', 'matroska', dest);
    const r = sh(FFMPEG, args);
    if (!r.ok || !fs.existsSync(dest)) {
      console.error(`clip build failed for ${clip.file}:\n${r.out}`);
      process.exit(2);
    }
    console.log(`clip ${clip.file} ${fs.statSync(dest).size}B ` +
      createHash('md5').update(fs.readFileSync(dest)).digest('hex').slice(0, 12));
  }
}

// The clip server runs as its own process on purpose. This proof waits between presses with Atomics.wait,
// which parks this thread for seconds at a time; a server living in this same process stops answering
// sockets while it is parked, media3 then sees a refused connection, and the proof blames the player for
// what was its own blocked loop. Both arrangements were measured on emulator-5554 on 2026-11-15.
function serve() {
  const errLog = fs.openSync(path.join(CLIP_DIR, 'clip-server.log'), 'w');
  const child = spawn(process.execPath, ['-e', CLIP_SERVER], {
    detached: true,
    stdio: ['ignore', 'ignore', errLog],
    env: { ...process.env, CLIP_PORT: String(PORT), CLIP_DIR },
  });
  child.unref();
  console.log(`clip server on :${PORT} for ${CLIP_DIR} (pid ${child.pid})`);
  return child;
}

const CLIP_SERVER = [
  "const http = require('http'), fs = require('fs'), path = require('path');",
  "const dir = process.env.CLIP_DIR;",
  "http.createServer((req, res) => {",
  "  const name = req.url.split('?')[0].split('/').filter(Boolean).join('/');",
  "  const file = path.join(dir, name);",
  "  if (!file.startsWith(dir) || !fs.existsSync(file)) { res.statusCode = 404; return res.end(); }",
  "  const buf = fs.readFileSync(file);",
  "  const range = req.headers.range;",
  "  if (range) {",                                   // media3 seeks with Range; a plain 200 breaks the ladder
  "    const m = /bytes=(\\d*)-(\\d*)/.exec(range);",
  "    const from = Number(m && m[1] ? m[1] : 0);",
  "    const to = m && m[2] ? Number(m[2]) : buf.length - 1;",
  "    res.writeHead(206, { 'Content-Range': 'bytes ' + from + '-' + to + '/' + buf.length,",
  "      'Accept-Ranges': 'bytes', 'Content-Length': to - from + 1, 'Content-Type': 'video/x-matroska' });",
  "    return res.end(buf.subarray(from, to + 1));",
  "  }",
  "  res.writeHead(200, { 'Content-Length': buf.length, 'Content-Type': 'video/x-matroska' });",
  "  res.end(buf);",
  "}).listen(Number(process.env.CLIP_PORT), '0.0.0.0');",
].join('\n');

/* ------------------------------------------------------------- install ---- */

function install() {
  // Two hazards this repo has already been bitten by: an incremental assembleDebug that quietly returns
  // yesterday's APK, and another agent's build replacing app-debug.apk while it is being pushed. The
  // snapshot copy plus its hash is what makes "the build under test" a fact rather than a hope.
  const src = path.resolve(APK);
  if (!fs.existsSync(src)) { console.error('no APK at ' + src + ' — build it first'); process.exit(2); }
  const stamp = `${fs.statSync(src).size}:${fs.statSync(src).mtimeMs}`;
  const snap = path.join('/tmp/audiopref', 'proof-' + createHash('md5').update(stamp).digest('hex').slice(0, 8) + '.apk');
  fs.mkdirSync(path.dirname(snap), { recursive: true });
  if (!fs.existsSync(snap)) fs.copyFileSync(src, snap);
  const md5 = createHash('md5').update(fs.readFileSync(snap)).digest('hex');
  console.log(`install ${path.basename(snap)} md5=${md5} size=${fs.statSync(snap).size}`);
  const r = adb(['install', '-r', '-t', snap]);
  if (!r.ok) { console.error('install failed:\n' + r.out); process.exit(2); }
  return md5;
}

/**
 * Pin the fixture backend and the household's ordered list. MainActivity writes both into shared
 * preferences; PlayerActivity then reads them in its own process, which is how a viewer reaches it.
 */
function pin(fixtureDir) {
  adb(['shell', 'am', 'force-stop', PKG]);
  adb(['shell', 'am', 'start', '-n', `${PKG}/com.scenix.tv.MainActivity`,
    '--es', 'fixture', `${fixtureDir}/home.json`, '--ez', 'setup', 'false']);
  sleep(9000);
  adb(['shell', 'am', 'force-stop', PKG]);
}

function launchPlayer(identity, extraArgs = []) {
  adb(['shell', 'am', 'force-stop', PKG]);
  adb(['shell', 'logcat', '-c']);
  adb(['shell', 'am', 'start', '-W', '-n', `${PKG}/com.scenix.tv.PlayerActivity`,
    '--es', 'profile', '1000', '--es', 'identity', identity, '--es', 'type', 'movie',
    ...extraArgs]);
}

const logs = () => adb(['logcat', '-d', '-s', 'ScenixPlayer']).out;

/** Wait until the picture is actually up, so "before prepare" claims are measured against a real prepare. */
// Which activity owns the screen right now. Two agents driving one emulator produced five "no picture"
// failures that were nobody's bug, so the runner names the contention instead of blaming the player.
let screenOwner = '';
function foreground() {
  const r = adb(['shell', 'dumpsys', 'activity', 'activities']);
  const m = /mFocusedApp=ActivityRecord\{\S+ u0 (\S+)/.exec(r.out || '');
  return m ? m[1].replace(/[}]$/, '') : '';
}

function waitPicture(timeoutMs = 90000) {
  const t0 = Date.now();
  let busySince = 0;
  while (Date.now() - t0 < timeoutMs) {
    if (/PICTURE /.test(logs())) return true;
    const fg = foreground();
    if (fg && !/PlayerActivity$/.test(fg)) {
      if (!busySince) busySince = Date.now();
      screenOwner = fg;
      // Somebody else put their screen on top and kept it: their driver is mid-run, and waiting 90 more
      // seconds for a frame that will never be ours only hides the real cause.
      if (Date.now() - busySince > 12000) return false;
    } else if (fg) {
      busySince = 0;
    }
    sleep(2000);
  }
  return false;
}

/* ------------------------------------------------------------------ ui ---- */

function uiDump() {
  adb(['shell', 'input', 'keyevent', 'KEYCODE_DPAD_UP']);   // any non-seeking key wakes the chrome
  sleep(1200);
  adb(['shell', 'uiautomator', 'dump', '/sdcard/proof-ui.xml']);
  return adb(['shell', 'cat', '/sdcard/proof-ui.xml']).out;
}

/** Tap the on-screen control whose label or content-description contains `needle`. Returns the match. */
function tapNeedle(needle) {
  const xml = uiDump();
  const nodes = xml.split('<node').slice(1);
  const scored = [];
  for (const n of nodes) {
    const desc = /\bcontent-desc="([^"]*)"/.exec(n)?.[1] || '';
    const text = /\btext="([^"]*)"/.exec(n)?.[1] || '';
    if (!`${desc} ${text}`.includes(needle)) continue;
    const g = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(n);
    if (!g) continue;
    scored.push({
      g,
      exact: [desc, text].some((v) => v.trim().toLowerCase() === needle.toLowerCase()),
      clickable: /clickable="true"/.test(n),
      shown: (text || desc).trim().slice(0, 64),
    });
  }
  // The row a viewer presses is clickable and says the language and nothing else. A status line that merely
  // mentions "English" inside a longer copy label ("720P · English flagged default, Hindi second") is not:
  // measured on emulator-5556 on 2026-11-16, where the first such node in document order swallowed the tap
  // and no pick happened at all. Exact-and-clickable first, then exact, then clickable, then shortest mention.
  scored.sort((p, q) => (Number(q.exact) - Number(p.exact)) || (Number(q.clickable) - Number(p.clickable)) ||
    p.shown.length - q.shown.length);
  const hit = scored[0];
  if (!hit) return { ok: false, xml, candidates: [] };
  const g = hit.g;
  const x = (Number(g[1]) + Number(g[3])) >> 1;
  const y = (Number(g[2]) + Number(g[4])) >> 1;
  adb(['shell', 'input', 'tap', String(x), String(y)]);
  return { ok: true, at: `${x},${y}`, label: needle, tapped: hit.shown,
    candidates: scored.slice(0, 3).map((c) => c.shown) };
}

/* ----------------------------------------------------------- scenarios ---- */

const results = [];
function check(scenario, name, condition, evidence) {
  results.push({ scenario, name, pass: !!condition, evidence: (evidence || '').slice(0, 500) });
  console.log(`${condition ? 'PASS' : 'FAIL'}  s${scenario} ${name}`);
  if (evidence) console.log('      ' + evidence.split('\n').join('\n      '));
}

function audioLines(text) {
  return text.split('\n').filter((l) => /AUDIO PREF|AUDIO ACTIVE|AUDIO PICK|AUDIO MIX/.test(l));
}

// Every scenario's raw span log stays on disk beside the verdict: a claim of "proven" has to be
// checkable line by line by somebody who did not sit at the screen.
function dumpLog(scenario, text) {
  try { fs.writeFileSync(path.join(CLIP_DIR, `scenario-${scenario}-logcat.txt`), text); } catch {}
}

function run(scenario, fn) {
  if (ONLY.length && !ONLY.includes(scenario)) return;
  console.log(`\n=== scenario ${scenario} ===`);
  fn();
}

makeClips();
const server = serve();
sleep(300);
// The clips live on this machine and the fixture URLs name the device's own loopback port, which keeps any
// household address out of shipped assets. Two AVDs here behave differently about that loopback: one hands an
// app's 127.0.0.1 connection to the host alias by itself, the other keeps it inside the device, where only
// `adb reverse` can carry it out. So the proof sets the reverse AND reports what each spelling answers, from
// the device, before any player is blamed for a socket nobody was listening on.
const rev = adb(['reverse', `tcp:${PORT}`, `tcp:${PORT}`]);
console.log(`adb reverse tcp:${PORT}: ${rev.ok ? 'set' : 'failed (' + rev.out.trim().slice(0, 120) + ')'}`);
for (const host of ['127.0.0.1', '10.0.2.2']) {
  const probe = adb(['shell', `sh -c 'printf "GET /ap-720.mkv HTTP/1.0\r\n\r\n" | nc -w 4 ${host} ${PORT} | head -c 12'`]);
  console.log(`device -> ${host}:${PORT}: ${(probe.out || '').trim() || 'no answer'}${probe.ok ? '' : ' (nc failed)'}`);
}

let self = '';
for (let try_ = 0; try_ < 12 && self !== 200; try_++) {
  self = await new Promise((done) => {
    const q = http.get(`http://127.0.0.1:${PORT}/ap-720.mkv`, (r) => { r.resume(); done(r.statusCode); });
    q.on('error', (e) => done(e.message));
    q.setTimeout(1500, () => { q.destroy(); done('timeout'); });
  });
  if (self !== 200) sleep(400);
}
console.log(`clip server answers ${PORT} from this host: ${self}`);
if (self !== 200) { console.error('clip server not answering; aborting before any device time is spent'); process.exit(2); }
const md5 = install();

run(1, () => {
  // The household asked Hindi -> English. This copy carries English first AND flagged default.
  pin('fixtures-ap');
  launchPlayer('ap-copy-720');
  if (!waitPicture()) return check(1, 'picture came up', false, screenOwner ? `device busy: ${screenOwner} held the screen` : 'no PICTURE line');
  const L = logs(), a = audioLines(L);
  dumpLog(1, L);
  const pref = a.find((l) => /AUDIO PREF src=prefs/.test(l)) || '';
  // The order has to appear twice over: once as the household list that came back from the hub, once
  // inside the decision for this copy. One proves it is user data, the other that it was applied.
  check(1, 'ordered list read from the hub as user data',
    a.some((l) => /AUDIO PREF order=hin,eng src=prefs/.test(l)) && /src=prefs order=hin,eng/.test(pref),
    [a.filter((l) => /AUDIO PREF order=/.test(l)).join('\n'), pref.trim()].join('\n'));
  check(1, 'preference applied before prepare', a.indexOf(pref) >= 0 &&
    L.indexOf('AUDIO PREF') < L.lastIndexOf('PICTURE'), [pref.trim(), ...L.split('\n').filter((l) => /PICTURE /.test(l))].join('\n'));
  const act = a.filter((l) => /AUDIO ACTIVE/.test(l)).pop() || '';
  check(1, 'Hindi is what the player reports playing (mono tone proves the stream, not the tag)',
    /lang=(hi|hin)\b/.test(act) && /ch=1/.test(act), act.trim());
});

run(2, () => {
  // Same media, same press, a household that left the list the other way round: English first.
  pin('fixtures-ap-eng');
  launchPlayer('ap-copy-720');
  if (!waitPicture()) return check(2, 'picture came up', false, screenOwner ? `device busy: ${screenOwner} held the screen` : 'no PICTURE line');
  const a = audioLines(logs());
  dumpLog(2, logs());
  const pref = a.find((l) => /AUDIO PREF src=prefs/.test(l)) || '';
  const act = a.filter((l) => /AUDIO ACTIVE/.test(l)).pop() || '';
  check(2, 'reversed household order flips the answer on identical media',
    /src=prefs order=eng,hin/.test(pref) && /want=eng/.test(pref) && /lang=(en|eng)\b/.test(act) && /ch=2/.test(act),
    [pref.trim(), act.trim()].join('\n'));
});

run(3, () => {
  // Language chosen inside the copy, then a manual Quality change to a copy whose streams are numbered
  // the other way round. The language must follow, the picture position must not jump, and the source
  // may only change because the new copy was asked for by name.
  pin('fixtures-ap');
  launchPlayer('ap-copy-720', ['--el', 'positionMs', '4000']);
  if (!waitPicture()) return check(3, 'picture came up', false, screenOwner ? `device busy: ${screenOwner} held the screen` : 'no PICTURE line');
  const before = logs();
  check(3, 'first copy plays Hindi', /AUDIO ACTIVE lang=(hi|hin)\b/.test(before));
  tapNeedle('Quality');
  sleep(1500);
  const sheet = uiDump();
  try { fs.writeFileSync(path.join(CLIP_DIR, 'scenario-3-quality-sheet.xml'), sheet); } catch {}
  console.log('    quality sheet rows: ' + (sheet.match(/text="[^"]{3,}"/g) || [])
    .map((t) => t.slice(6, -1)).slice(0, 12).join(' | '));
  const pick = tapNeedle('Hindi first');            // the alternative copy, named by its own label
  sleep(1500);
  const L = logs(), a = audioLines(L);
  dumpLog(3, L);
  const prefs = a.filter((l) => /AUDIO PREF src=prefs/.test(l));
  const second = prefs[1] || '';
  const act = a.filter((l) => /AUDIO ACTIVE/.test(l)).pop() || '';
  check(3, 'Quality press reached another copy', pick.ok && !!second,
    [pick.ok ? `tapped ${pick.at}` : 'copy row not found in sheet: ' + sheet.slice(0, 200), second.trim()].join('\n'));
  check(3, 'the language preference re-applies to the new copy by language, not index',
    /copy=hin,eng/.test(second) && /want=hin/.test(second) && /row=a:1/.test(second) && /lang=(hi|hin)\b/.test(act) && /ch=1/.test(act),
    [second.trim(), act.trim()].join('\n'));
  const pos = Number(/pos=(\d+)/.exec(second)?.[1] || 0);
  check(3, 'playhead carried across the Quality change (started from positionMs 4000)', pos >= 4000, `pos=${pos}`);
});

run(4, () => {
  // A track change the copy can satisfy must NOT re-resolve or restart: same prepare, same playhead,
  // only the selected stream moves.
  pin('fixtures-ap');
  launchPlayer('ap-copy-720');
  if (!waitPicture()) return check(4, 'picture came up', false, screenOwner ? `device busy: ${screenOwner} held the screen` : 'no PICTURE line');
  const before = logs();
  const preparesBefore = (audioLines(before).filter((l) => /AUDIO PREF src=/.test(l))).length;
  const picBefore = (before.match(/PICTURE /g) || []).length;
  tapNeedle('Audio');
  sleep(1500);
  uiDump();
  const pick = tapNeedle('English');
  sleep(4000);
  const L = logs(), a = audioLines(L);
  dumpLog(4, L);
  const picks = a.filter((l) => /AUDIO PICK/.test(l));
  const act = a.filter((l) => /AUDIO ACTIVE/.test(l)).pop() || '';
  const preparesAfter = a.filter((l) => /AUDIO PREF src=/.test(l)).length;
  const picAfter = (L.match(/PICTURE /g) || []).length;
  check(4, 'the language row inside this copy was pressed', pick.ok,
    pick.ok ? `tapped ${pick.at} — "${pick.tapped}"` : 'no English row in the Audio sheet');
  check(4, 'the pick is recorded as a language, not a position',
    picks.some((l) => /restart=false/.test(l) && /lang=eng/.test(l)), picks.join('\n').trim());
  check(4, 'no re-resolve and no restart for an in-copy change',
    preparesAfter === preparesBefore && picAfter === picBefore,
    `AUDIO PREF lines before=${preparesBefore} after=${preparesAfter}; PICTURE lines before=${picBefore} after=${picAfter}`);
  check(4, 'English now plays (stereo tone proves the stream)', /lang=(en|eng)\b/.test(act) && /ch=2/.test(act), act.trim());
});

run(5, () => {
  // Nothing carries the language: the viewer must be told, and told something that survives the next
  // status line. The wording names both places to go: Audio lists this copy's languages, Quality lists
  // other copies.
  pin('fixtures-ap');
  launchPlayer('ap-copy-tamil');
  if (!waitPicture()) return check(5, 'picture came up', false, screenOwner ? `device busy: ${screenOwner} held the screen` : 'no PICTURE line');
  const L = logs(), a = audioLines(L);
  const pref = a.find((l) => /AUDIO PREF src=prefs/.test(l)) || '';
  dumpLog(5, L);
  check(5, 'the copy is judged against the ask and found short',
    /want=copy-default/.test(pref) && /missing=hin/.test(pref), pref.trim());
  // The sentence is a status line, not a dialog: it is there and then the chrome hides it. A single
  // snapshot of the screen proves nothing about what a viewer actually reads, so the proof watches
  // for the words and reports how long they were up.
  let xml = ''; let seenMs = -1;
  for (let t = 0; t < 12 && seenMs < 0; t++) {
    sleep(500);
    const dump = uiDump();
    if (/No Hindi audio in this copy/.test(dump)) { xml = dump; seenMs = (t + 1) * 500; }
  }
  const said = seenMs > 0;
  check(5, 'viewer was told in words on screen', said,
    said ? `read by the viewer ${seenMs}ms after the first frame\n` + (/\btext="[^"]*No Hindi audio[^"]*"/.exec(xml)?.[0] || '').trim()
      : 'status sentence never appeared within 6s of the first frame');
  // Telling the viewer that Hindi is missing is half the sentence: they also have to know what the set is
  // playing now, or "no Hindi" reads like a broken player rather than a property of this copy.
  check(5, 'the message names the language it fell back to', /playing Tamil instead/.test(xml),
    (/\btext="[^"]*(playing|instead)[^"]*"/.exec(xml)?.[0] || 'fallback language not rendered').trim());
  // The same sentence has to tell the viewer which of two different things happened: this level is locked for
  // the title, or the ask simply could not be met here. Only the answer's own quality state says which, and
  // this fixture pins the Tamil copy to one level so the sentence can be watched saying it.
  check(5, 'a pinned level is named as pinned rather than blamed on audio',
    /Quality is set to 1080p for this title/.test(xml),
    (/\btext="[^"]*Quality is set[^"]*"/.exec(xml)?.[0] || 'pinned-level wording not rendered').trim());
  const act = a.filter((l) => /AUDIO ACTIVE/.test(l)).pop() || '';
  check(5, 'the copy still plays its own default rather than failing', /lang=(ta|tam)\b/.test(act), act.trim());
});

try { server.kill(); } catch {}
adb(['reverse', '--remove', `tcp:${PORT}`]);   // leave the device as this proof found it
fs.writeFileSync(path.join(CLIP_DIR, 'proof-log.json'), JSON.stringify({ md5, dev: DEV, at: new Date().toISOString(), results }, null, 1));
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} assertions passed on ${DEV}`);
if (!results.length) console.log('NOTHING PROVEN: no scenario ran, so nothing was measured');
else if (failed.length) console.log('NOT PROVEN: ' + failed.map((f) => `s${f.scenario} ${f.name}`).join('; '));
else console.log('ALL PROVEN on device');
process.exitCode = failed.length || !results.length ? 1 : 0;
