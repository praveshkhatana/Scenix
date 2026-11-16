#!/usr/bin/env node
/**
 * scripts/check-play-cause-tags.mjs — every ask the player makes says WHICH ask it was.
 *
 * The problem this pins: two different presses can emit byte-identical ask spans. The language press
 * and the subtitle press both reach the re-ask path, both re-arm the request generation, and both end
 * at `PICTURE +Nms after asking for this copy`. A reader cannot tell them apart, so "this press
 * prepared nothing" is unprovable from the outside -- the silence and the extra prepare look exactly
 * the same. The fix is a word: `cause=play|audio|source|live`, carried through the warming retry like
 * the press time is, because a retry is the same press asking again.
 *
 * The vocabulary is not this file's to invent. `scripts/bench-lock.mjs` exports `PLAY_CAUSES` so the
 * bench arbiter and the player agree on one list, and this gate reads that list rather than keeping a
 * second copy that can rot. If the two drift, the gate fails -- which is the point.
 *
 * The second thing this pins is subtler and cost a real bug to find: **the cause is captured at the
 * moment the copy is attached to the player, not read at the moment the first frame arrives.** If the
 * viewer picks a language while the first Play press is still waiting, the language press becomes the
 * current request -- but the picture on the wall is still the one the first press asked for. Reading
 * the ask-time field at frame time would label that picture `cause=audio`, a false claim about a frame
 * the audio press never caused. So the gate requires the attach site to write the cause, and the log
 * site to read the attach-time value.
 *
 * It also pins the tv* preflight: a bench script pointed at a serial that is not attached used to
 * print a complete table of "unknown" rows and exit 0 -- a report about a television nobody switched
 * on, reported as success. Now it fails loudly and names the serial.
 *
 * No port, no device, no network: this reads source. It is a quick-tier gate.
 */
'use strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLAYER = path.join(ROOT, 'app/src/main/java/com/scenix/tv/PlayerActivity.kt');
const BENCH_LOCK = path.join(ROOT, 'scripts/bench-lock.mjs');
const TV_DEVICE = path.join(ROOT, 'scripts/tv-device.mjs');

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, pass: true });
    console.log('  ok  ' + name);
  } catch (e) {
    results.push({ name, pass: false, detail: e.message });
    console.log('  FAIL  ' + name + ': ' + e.message);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function assertMatch(text, re, msg) {
  assert(re.test(text), msg + ' (pattern ' + re + ')');
}

const player = fs.readFileSync(PLAYER, 'utf8');
const bench = fs.readFileSync(BENCH_LOCK, 'utf8');

// ---------------------------------------------------------------------------------------------
// 1. The vocabulary is shared, not duplicated.
// ---------------------------------------------------------------------------------------------
check('the bench arbiter exports the cause vocabulary the player has to use', () => {
  assertMatch(bench, /export\s+(?:const|let|var)\s+PLAY_CAUSES\s*=/,
    'scripts/bench-lock.mjs does not export PLAY_CAUSES — the player and the arbiter must share one list');
  const m = /PLAY_CAUSES\s*=\s*\[([^\]]*)\]/.exec(bench);
  assert(m, 'PLAY_CAUSES is not a literal list');
  const words = m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
  sameOrder(words, ['play', 'audio', 'source', 'live'],
    'the shared vocabulary changed: ' + JSON.stringify(words));
});
function sameOrder(actual, expected, msg) {
  assert(actual.length === expected.length && actual.every((v, i) => v === expected[i]),
    msg);
}

// ---------------------------------------------------------------------------------------------
// 2. The player's ask paths carry a cause.
// ---------------------------------------------------------------------------------------------
check('resolvePlay takes a cause and carries it through the warming retry', () => {
  assertMatch(player, /private fun resolvePlay\([\s\S]*?cause:\s*String\s*=\s*"play"/,
    'resolvePlay does not take a `cause: String` parameter defaulting to "play"');
  assertMatch(player, /resolvePlay\(spec,\s*positionMs,\s*warmTries\s*-\s*1,\s*source,\s*extra,\s*pressAt\s*=\s*pressAt,\s*cause\s*=\s*cause\)/,
    'the warming retry does not carry the SAME cause — a retry is the same press asking again');
});

check('askSwitch takes a cause and carries it through its warming retry', () => {
  assertMatch(player, /private fun askSwitch\([\s\S]*?cause:\s*String\s*=\s*"source"/,
    'askSwitch does not take a `cause: String` parameter defaulting to "source"');
  assertMatch(player, /askSwitch\(body,\s*positionMs,\s*playWhenReady,\s*warmTries\s*-\s*1,\s*automatic,\s*quiet,\s*cause\s*=\s*cause\)/,
    'the switch retry does not carry the same cause');
});

check('each ask site names its cause explicitly, so the tag can be pinned rather than assumed', () => {
  // Every `resolvePlay(` / `askSwitch(` CALL that is not a retry must carry a literal cause. A fixed
  // window is the wrong instrument here -- it reads the function DECLARATION as a call site (the
  // parameters span several lines) and it truncates the multi-line calls it is meant to see. Take the
  // argument list by matching parentheses instead, and skip anything introduced by `fun`.
  const calls = [];
  const re = /\b(resolvePlay|askSwitch)\s*\(/g;
  let m;
  while ((m = re.exec(player)) !== null) {
    const before = player.slice(Math.max(0, m.index - 40), m.index);
    if (/\bfun\s+$/.test(before)) continue;           // this is the declaration, not a call
    if (before.includes('//')) continue;              // inside a comment
    const open = player.indexOf('(', m.index);
    let depth = 0;
    let close = -1;
    for (let i = open; i < player.length; i++) {
      const c = player[i];
      if (c === '(') depth++;
      else if (c === ')') { depth--; if (depth === 0) { close = i; break; } }
    }
    if (close < 0) continue;
    calls.push({ fn: m[1], body: player.slice(open + 1, close) });
    re.lastIndex = close;
  }
  assert(calls.length >= 8, `expected at least 8 ask call sites, found ${calls.length}`);
  const untagged = calls.filter((c) => !/cause\s*=/.test(c.body));
  assert(untagged.length === 0,
    'ask call sites without an explicit cause: ' + untagged.map((c) => c.fn + '(' + c.body.trim().replace(/\s+/g, ' ').slice(0, 70) + ')').join(' | '));
  const literals = new Set();
  for (const c of calls) {
    const lm = /cause\s*=\s*"([a-z]+)"/.exec(c.body);
    if (lm) literals.add(lm[1]);
  }
  for (const tag of literals) {
    assert(['play', 'audio', 'source', 'live'].includes(tag),
      `the player uses a cause outside the shared vocabulary: ${tag}`);
  }
  assert(literals.has('play'), 'no ask site is tagged `play`');
  assert(literals.has('audio'), 'no ask site is tagged `audio`');
  assert(literals.has('source'), 'no ask site is tagged `source`');
  assert(literals.has('live'), 'no ask site is tagged `live`');
});

// ---------------------------------------------------------------------------------------------
// 3. The cause is captured at the ATTACH, and the frame reads the attach-time value.
// ---------------------------------------------------------------------------------------------
check('the cause is written where the copy is attached to the player', () => {
  assertMatch(player, /p\.setMediaItem\(item,\s*mediaStart\)[\s\S]{0,200}?pictureShownCause\s*=\s*pictureAskedCause/,
    'the attach site does not capture the cause — the frame would be attributed to whichever press asked last');
});

check('the first-frame log reads the attach-time cause, not the ask-time one', () => {
  // Line-based, not a fixed character window: the log call spans several lines and any character
  // window narrow enough to stay inside it gets cut by the first `)` it meets.
  const lines = player.split('\n');
  const at = lines.findIndex((l) => /"PICTURE \+"/.test(l));
  assert(at >= 0, 'the PICTURE log line was not found');
  const window = lines.slice(at, at + 8).join('\n');
  assertMatch(window, /cause=" \+ pictureShownCause/,
    'the PICTURE line does not print the attach-time cause (pictureShownCause)');
  assert(!/cause=" \+ pictureAskedCause/.test(window),
    'the PICTURE line still prints the ask-time cause, which mislabels a frame that a later press did not cause');
});

check('the two cause fields are distinct, so the attach-time one is not an alias', () => {
  assertMatch(player, /@Volatile private var pictureAskedCause\s*=/,
    'the ask-time cause field is missing');
  assertMatch(player, /@Volatile private var pictureShownCause\s*=/,
    'the attach-time cause field is missing');
});

// ---------------------------------------------------------------------------------------------
// 4. The tv* preflight: an absent serial is a loud failure, not a table of unknown rows.
// ---------------------------------------------------------------------------------------------
check('the tv preflight module exists and names the serial it wanted', () => {
  assert(fs.existsSync(TV_DEVICE), 'scripts/tv-device.mjs does not exist');
  const mod = fs.readFileSync(TV_DEVICE, 'utf8');
  assertMatch(mod, /export function requireDevice\(/, 'requireDevice is not exported');
  assertMatch(mod, /serial wanted:/, 'the failure does not name the serial it wanted');
  assertMatch(mod, /adb sees:/, 'the failure does not list what adb actually sees');
  assertMatch(mod, /process\.exit\(2\)/, 'the failure does not exit non-zero');
  assertMatch(mod, /Nothing was measured, so there is no report/,
    'the failure does not say that nothing was measured');
});

check('every tv* bench script calls the preflight before it measures anything', () => {
  const names = ['tvjank', 'tvtrace', 'tvwalk', 'tvparity', 'tvsweep', 'tvsweep-full', 'tvjump', 'tvwarm'];
  const missing = [];
  for (const n of names) {
    const p = path.join(ROOT, 'scripts', n + '.mjs');
    if (!fs.existsSync(p)) { missing.push(n + ' (no script)'); continue; }
    const t = fs.readFileSync(p, 'utf8');
    if (!/requireDevice\(DEV/.test(t)) { missing.push(n + ' (no preflight call)'); continue; }
    const callAt = t.indexOf('requireDevice(DEV');
    // The call has to come after DEV is defined and before the first adb call.
    const devAt = t.search(/const DEV\s*=/);
    const firstAdb = t.search(/\badb\(|execSync\(\s*`adb|run\(\s*['"]shell/);
    if (devAt < 0 || devAt > callAt) { missing.push(n + ' (preflight before DEV is defined)'); continue; }
    if (firstAdb >= 0 && firstAdb < callAt) { missing.push(n + ' (measures before the preflight)'); continue; }
  }
  assert(missing.length === 0, 'tv scripts without the preflight: ' + missing.join(', '));
});

// ---------------------------------------------------------------------------------------------

const failed = results.filter((r) => !r.pass);
console.log('\n' + (failed.length ? `${failed.length}/${results.length} checks FAILED` : `play cause tags: ${results.length}/${results.length} checks OK`));
if (failed.length) {
  for (const f of failed) console.log('FAILED: ' + f.name + ' — ' + f.detail);
  process.exit(1);
}
