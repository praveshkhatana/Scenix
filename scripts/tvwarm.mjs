#!/usr/bin/env node
/*
 * scripts/tvwarm.mjs — does re-entering Settings in the same process stop paying for the page?
 *
 * Task-20 asks whether the deferred plate bill is a property of the first entry or of every entry. Answering it needs
 * two entries inside one process, which no phase-based harness gives you (each phase force-stops), and it has to be
 * answered at panel scale: an emulator builds a row in ~1 ms, under the span reporting budget, so the names are
 * silent there. The probe reports every `settings.*` span over --ms, then BACK out and re-enter with the same nav
 * walk tvjump uses, and totals the spans per entry by splitting the log on the per-entry `span settings.rows cat`
 * boundary rather than by a line offset (a buffer that rolls mid-window silently discards the warm entry, which is
 * exactly how the first version of this reported "warm = 0 ms").
 *
 *   ADB=/opt/homebrew/bin/adb DEV=192.168.0.45:5555 HUB_URL=http://192.168.0.177:8791 node scripts/tvwarm.mjs
 */
'use strict';
import { spawnSync } from 'node:child_process';
import { requireDevice } from './tv-device.mjs';
const ADB = process.env.ADB || 'adb';
const DEV = process.env.DEV || 'emulator-5554';

// The device this run is about to measure has to be attached, or there is no report to give.
// See scripts/tv-device.mjs: a bench run that prints a table of "unknown" rows against a
// television nobody switched on is a claim about a screen that was never touched.
requireDevice(DEV, { adb: ADB, who: 'tvwarm' });
const HUB = process.env.HUB_URL || 'http://10.0.2.2:8791';
const PKG = process.env.PKG || 'com.scenix.tv.debug';
const argv = process.argv.slice(2);
const MS = argv.includes('--ms') ? argv[argv.indexOf('--ms') + 1] : '4';

const adb = (...a) => { const r = spawnSync(ADB, ['-s', DEV, ...a], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }); return (r.stdout || '') + (r.stderr || ''); };
const sh = (c) => adb('shell', c);
const sleep = (ms) => spawnSync('/bin/sleep', [(ms / 1000).toFixed(3)]);
const key = (k, s = 260) => { sh(`input keyevent ${k}`); sleep(s); };

function focusLabel() {
  sh('uiautomator dump /sdcard/tvwarm.xml >/dev/null');
  const xml = sh('cat /sdcard/tvwarm.xml').replace(/\r/g, '');
  const n = [...xml.matchAll(/<node\b[^>]*>/g)].map((m) => m[0]).find((s) => /focused="true"/.test(s)) || '';
  return ((n.match(/content-desc="([^"]*)"/) || [])[1] || (n.match(/text="([^"]*)"/) || [])[1] || '');
}
function toSettings() {
  for (let i = 0; i < 6; i++) { if (/home|movies|series|games|live|search|setting/i.test(focusLabel())) break; key('KEYCODE_DPAD_UP', 320); }
  for (let i = 0; i < 14; i++) { if (/setting/i.test(focusLabel())) break; key('KEYCODE_DPAD_RIGHT', 320); }
  key('KEYCODE_DPAD_CENTER', 3200);
}
// Which activity is in front. Three paths exist on this build and only one answers:
//   dumpsys window windows | grep mCurrentFocus   -> prints nothing
//   dumpsys activity activities | grep mResumedActivity -> empty pipe (Broken pipe warning)
//   dumpsys window | grep mCurrentFocus           -> answers, so this is what we use
const topActivity = () => (sh('dumpsys window | grep -m1 mCurrentFocus').match(/([A-Za-z]+Activity)/) || [])[1] || '?';

function tally(lines) {
  const names = new Map(); let total = 0; let calls = 0;
  for (const l of lines) {
    const m = l.match(/^span (settings\.[\w. ]+?)(?: cat=\d+)? ([\d.]+)ms$/);
    if (!m) continue;
    names.set(m[1], (names.get(m[1]) || 0) + parseFloat(m[2]));
    total += parseFloat(m[2]); calls++;
  }
  const plates = [...names].filter(([k]) => k.includes('plate'));
  const waits = lines.filter((l) => l.startsWith('wait settings.data'));
  const g = (k) => (names.get(k) || 0).toFixed(1);
  return `named ${total.toFixed(1)}ms over ${calls} spans | plates ${plates.reduce((a, [, v]) => a + v, 0).toFixed(1)}ms over ${plates.length}`
    + ` | rows.later ${g('settings.rows.later')} rows ${g('settings.rows')} strip ${g('settings.categoryStrip')}`
    + ` topBar ${g('settings.topBar')} rail ${g('settings.phoneRail')} | ${waits.join(', ') || 'no hub wait reported'}`;
}

sh(`setprop debug.scenix.perf 1`, ); sh(`setprop debug.scenix.perf.ms ${MS}`); sh('logcat -c');
sh(`am force-stop ${PKG}`);
sh(`am start -n ${PKG}/com.scenix.tv.MainActivity --es hub_url ${HUB}`); sleep(7000);
key('KEYCODE_DPAD_CENTER', 2600);                         // profile gate -> first profile
console.log(`tvwarm on ${DEV} (${PKG}), span budget ${MS}ms`);
toSettings();
console.log(`  entry 1 (cold process)  ${topActivity()}`);
const mark = Date.now();
key('KEYCODE_BACK', 2500);
for (let i = 0; i < 4; i++) { key('KEYCODE_DPAD_UP', 300); if (/home|movies|series|games|live|search|setting/i.test(focusLabel())) break; }
toSettings();
console.log(`  entry 2 (same process)  ${topActivity()}`);
const raw = sh('logcat -d -s ScenixPerf:I *:S').replace(/\r/g, '').split('\n').filter((l) => l.includes('I ScenixPerf: '));
// Split entries by silence, not by a span name. The first version cut on `span settings.rows cat`, but that line
// fires mid-entry (the eager pass), so the previous entry's deferred spans landed in the next window and the second
// entry read ~1.6x more expensive than it was — an artifact of my own slicing, not a property of the device.
const stamps = raw.map((l) => { const m = l.match(/^(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\.(\d\d\d)/); return m ? Date.UTC(2000, +m[1] - 1, +m[2], +m[3], +m[4], +m[5]) : NaN; });
const all = raw.map((l) => l.split('I ScenixPerf: ')[1].trim());
const GAP_MS = parseInt(argv.includes('--gap') ? argv[argv.indexOf('--gap') + 1] : '2500', 10);
const cuts = [];
for (let i = 1; i < all.length; i++) {
  if (Number.isFinite(stamps[i]) && Number.isFinite(stamps[i - 1]) && stamps[i] - stamps[i - 1] >= GAP_MS) cuts.push(i);
}
if (all.length) cuts.unshift(0);
if (cuts.filter((c) => all.slice(c).some((l) => l.startsWith('span settings.rows'))).length < 2) console.log('  NOTE fewer than 2 Settings entries captured — this comparison needs two');
cuts.forEach((c, n) => {
  const end = n + 1 < cuts.length ? cuts[n + 1] : all.length;
  const w = all.slice(c, end);
  if (!w.some((l) => l.startsWith('span settings.'))) return;      // a window with no Settings work is not an entry
  const when = Number.isFinite(stamps[c]) ? `+${((stamps[c] - stamps[cuts[0]]) / 1000).toFixed(1)}s` : '';
  console.log(`  ENTRY ${n + 1} @ ${when}: ${tally(w)}`);
});
for (const p of ['debug.scenix.perf', 'debug.scenix.perf.ms']) sh(`setprop ${p} ''`);
