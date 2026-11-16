#!/usr/bin/env node
/*
 * scripts/tvparity.mjs — does the lazy overlay path draw what the eager one drew?
 *
 * ShelfAdapter now decides, once per row, which optional overlays that row needs (`planOverlays()`) and
 * stands only those up with the holder, instead of welding nine chips onto every tile at build time. The
 * claim is that nothing a pack actually shows disappeared — only views that were built and never drawn.
 * Pixel diffs cannot prove that on a TV: art finishes loading at different moments in each run, so an
 * identical screen and a different screenshot are the same event. This asks a question that is stable
 * across image timing instead: walk the same pack twice — once with planning, once with `abl=eager`, which
 * keeps the old always-build-the-whole-tree path in the same binary — and compare the set of visible text
 * and content-description labels plus the mounted node count.
 *
 *   DEV=emulator-5554 HUB_URL=http://10.0.2.2:8791 node scripts/tvparity.mjs
 *   node scripts/tvparity.mjs --pack scenix-netflix     # sets the debug app's theme pref first
 *   node scripts/tvparity.mjs --rows 14                 # how far down Home to walk
 *
 * Needs a device (adb), like tvjank; it is not discovered by test-all.mjs because it matches no check-*
 * name, so it belongs in the runner's "need a device, run them by hand" table next to tvjank.mjs.
 * Exit 1 when a DRAWN FACT (rank numeral, badge, rating string, the accessibility descriptions naming
 * them) exists on one path and not the other, or when the two screens hold so little in common that the
 * walk itself diverged. Plain title overlap is reported but tolerated: two walks of a live hub settle at
 * slightly different scroll offsets, and a card above or below the fold is not a rendering difference.
 *
 * A smaller mounted-node count in the lazy pass is the point of the fix, not a failure: the extra nodes
 * eager carries are chips with no text on those rows. The equality that must hold is over LABELS.
 */
'use strict';
import { spawnSync } from 'node:child_process';
import { requireDevice } from './tv-device.mjs';

const DEV = process.env.DEV || 'emulator-5554';
const PKG = process.env.PKG || 'com.scenix.tv.debug';
const HUB = process.env.HUB_URL || 'http://10.0.2.2:8791';
const ADB = process.env.ADB || 'adb';

// The device this run is about to measure has to be attached, or there is no report to give.
// See scripts/tv-device.mjs: a bench run that prints a table of "unknown" rows against a
// television nobody switched on is a claim about a screen that was never touched.
requireDevice(DEV, { adb: ADB, who: 'tvparity' });
const arg = (n) => { const i = process.argv.indexOf('--' + n); return i >= 0 ? process.argv[i + 1] : undefined; };
const PACK = arg('pack');                       // optional: rewrite the debug app's theme pref first
const DOWN = parseInt(arg('rows', '10'), 10);   // how far down Home to walk before reading the screen

const run = (...a) => (spawnSync(ADB, ['-s', DEV, ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout || '');
const sleep = (ms) => spawnSync('/bin/sleep', [(ms / 1000).toFixed(3)]);
const key = (k, settle = 240) => { run('shell', 'input', 'keyevent', k); sleep(settle); };

function setPack(id) {
  if (!id) return;
  // The running process owns this file and flushes its own copy when it dies, so editing prefs under a
  // live app just gets overwritten — stop it first.
  run('shell', 'am', 'force-stop', PKG); sleep(700);
  const xml0 = run('exec-out', `run-as ${PKG} cat shared_prefs/scenix.xml`);
  if (!xml0.includes('<map')) { console.log(`cannot read ${PKG} prefs on ${DEV} (needs a debuggable build + run-as)`); process.exit(2); }
  // SharedPreferences writes `<string name="x">value</string>` and reads ONLY that element form, so a
  // value handed back as an attribute is silently ignored — which once made this script think it had
  // switched packs while the app stayed on its default.
  const xml = xml0.includes('name="theme"')
    ? xml0.replace(/<string name="theme"[^>]*>[^<]*<\/string>/g, `<string name="theme">${id}</string>`)
    : xml0.replace('</map>', `    <string name="theme">${id}</string>\n</map>`);
  const w = spawnSync(ADB, ['-s', DEV, 'shell', `run-as ${PKG} tee shared_prefs/scenix.xml`], { input: xml, stdio: ['pipe', 'ignore', 'pipe'] });
  const back = run('exec-out', `run-as ${PKG} cat shared_prefs/scenix.xml`);
  // The value lives as element text now, so match it that way — a quoted-attribute check here once
  // declared a successful write a failure.
  if (!back.includes(`>${id}<`) && !back.includes(`value="${id}"`)) {
    console.log('theme pref did not stick: ' + ((w.stderr || '').trim() || back.slice(0, 120)));
    process.exit(2);
  }
  console.log(`pack set to ${id}`);
}

function snap(abl) {
  run('shell', `setprop debug.scenix.abl ${abl ? JSON.stringify(abl) : '""'}`);
  run('shell', 'am', 'force-stop', PKG); sleep(700);
  run('shell', 'am', 'start', '-n', `${PKG}/com.scenix.tv.MainActivity`, '--es', 'hub_url', HUB);
  sleep(7000);
  key('KEYCODE_DPAD_CENTER');            // profile gate ("Who's watching?")
  sleep(5000);
  for (let i = 0; i < DOWN; i++) key('KEYCODE_DPAD_DOWN', 480);
  sleep(1500);                          // let the rails settle before reading the tree
  run('shell', 'uiautomator dump /sdcard/tvparity.xml >/dev/null 2>&1');
  const xml = run('exec-out', 'cat', '/sdcard/tvparity.xml');
  if (!xml.includes('<node')) { console.log('uiautomator returned no tree — is this a native screen?'); process.exit(2); }
  const labels = [...xml.matchAll(/text="([^"]*)"/g), ...xml.matchAll(/content-desc="([^"]*)"/g)]
    .map((m) => m[1]).filter(Boolean).sort();
  return { nodes: (xml.match(/<node/g) || []).length, labels };
}

setPack(PACK);
const lazy = snap('');
const eager = snap('eager');
run('shell', 'setprop debug.scenix.abl ""');

// What must be equal is what the fix could plausibly have removed: the drawn facts themselves — rank
// numerals, NEW/match badges, rating strings — and any accessibility description that names them. Titles
// and captions are NOT an invariant here: two walks of a live hub land at slightly different scroll
// offsets, so a card can sit above the fold in one pass and below it in the other (that exact noise once
// made this script fail on "A Dog's Perfect Christmas" alone). Title sets are reported, and only a large
// divergence is treated as the screens being genuinely different.
const chip = (t) => /^\d{1,2}$/.test(t) || /^\d+%$/.test(t) || /^New\b/i.test(t) || /★|\brating\b|\brank\b/i.test(t);
const chipsOf = (x) => x.labels.filter(chip);
const stat = (name, x) => console.log(`${name.padEnd(13)} ${String(x.nodes).padStart(4)} mounted nodes, ` +
  `${String(x.labels.length).padStart(3)} visible labels, ${chipsOf(x).length} of them drawn facts ` +
  `[${chipsOf(x).slice(0, 14).join(' , ') || 'none'}]`);
stat('planned-lazy', lazy); stat('abl=eager', eager);

const A = chipsOf(lazy), B = chipsOf(eager);
const onlyLazy = A.filter((v) => !B.includes(v)), onlyEager = B.filter((v) => !A.includes(v));
console.log(`drawn facts only in lazy: ${onlyLazy.join(' | ') || 'none'}`);
console.log(`drawn facts only in eager: ${onlyEager.join(' | ') || 'none'}`);

const titles = (x) => x.labels.filter((t) => !chip(t));
const ta = [...new Set(titles(lazy))], tb = [...new Set(titles(eager))];   // dedup: a rating appears per card
const shared = ta.filter((t) => tb.includes(t));
const union = new Set([...ta, ...tb]).size;
const driftA = ta.filter((t) => !tb.includes(t)).slice(0, 6).join(' | ') || '-';
const driftB = tb.filter((t) => !ta.includes(t)).slice(0, 6).join(' | ') || '-';
const jac = shared.length / Math.max(1, union);
console.log(`text overlap ${shared.length}/${union} (${(jac * 100).toFixed(0)}%)` +
  (jac > 0.95 ? '' : ` — drift lazy-only: ${driftA} / eager-only: ${driftB}`));

if (lazy.nodes >= eager.nodes) console.log('note: lazy mounted as many or more views than eager at this scroll position');
const bad = onlyLazy.length + onlyEager.length + (jac < 0.6 ? 1 : 0);
console.log(bad ? `\nFAIL: ${onlyLazy.length + onlyEager.length} drawn fact(s) differ${jac < 0.6 ? ' and the screens hold different content' : ''}`
  : '\nPASS: every drawn fact matches; the two paths render the same screen');
process.exit(bad ? 1 : 0);
