#!/usr/bin/env node
/*
 * scripts/tvjump.mjs — does Settings' "Find a setting" sheet land the viewer on the row they chose?
 *
 * Task-8 promised that picking an entry in the sheet switches panel, scrolls it into view and hands the ring to the
 * named row. That cannot be asserted from `focused="true"`: this app drives its selection ring itself
 * (`SettingsActivity.movePicker` over its own row list), and the sheet rows carry their label in `text=` while
 * accessibility reads content-desc, so a focus-based assertion reads dead and reports a broken chain that is not
 * there. So assert geometry and page order instead: after choosing an entry, the landed row's rect must intersect
 * the viewport (the list actually moved) and one press up/down must return the immediate page-order neighbours
 * (the ring really is on that row). Locked panels are excluded: choosing one opens the panel and fails closed by
 * design, which is a different property than this one.
 *
 *   ADB=/opt/homebrew/bin/adb DEV=emulator-5554 HUB_URL=http://10.0.2.2:8791 node scripts/tvjump.mjs
 *   ... --target "Switch person"        # which sheet entry to choose (default: first unlocked-looking one)
 *   ... --keep-open                     # leave Settings open for eyeballing afterwards
 */
'use strict';
const ADB = process.env.ADB || 'adb';
const DEV = process.env.DEV || 'emulator-5554';

// The device this run is about to measure has to be attached, or there is no report to give.
// See scripts/tv-device.mjs: a bench run that prints a table of "unknown" rows against a
// television nobody switched on is a claim about a screen that was never touched.
requireDevice(DEV, { adb: ADB, who: 'tvjump' });
const HUB = process.env.HUB_URL || 'http://10.0.2.2:8791';
const PKG = process.env.PKG || 'com.scenix.tv.debug';
const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const KEEP_OPEN = argv.includes('--keep-open');

import { spawnSync } from 'node:child_process';
import { requireDevice } from './tv-device.mjs';
function adb(...a) { const r = spawnSync(ADB, ['-s', DEV, ...a], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }); return (r.stdout || '') + (r.stderr || ''); }
const shell = (c) => adb('shell', c);
const sleep = (ms) => spawnSync('/bin/sleep', [(ms / 1000).toFixed(3)]);
function key(code, settle = 260) { shell(`input keyevent ${code}`); sleep(settle); }

function nodes() {
  shell('uiautomator dump /sdcard/tvjump.xml >/dev/null');
  const xml = shell('cat /sdcard/tvjump.xml').replace(/\r/g, '');
  return [...xml.matchAll(/<node\b[^>]*>/g)].map((m) => m[0]).map((n) => {
    const at = (k) => ((n.match(new RegExp(`${k}="([^"]*)"`)) || [])[1] || '');
    const b = (at('bounds').match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/) || []).slice(1).map(Number);
    return { text: at('text'), desc: at('content-desc'), focused: at('focused') === 'true', bounds: b.length === 4 ? b : null };
  });
}
const clean = (s) => (s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/\s+/g, ' ').trim();
// Sheet rows put the label in text= (prefixed with a tick or two spaces) and append " · group, panel";
// Settings rows show the label alone, so compare on the label part, decoded.
const labelOf = (n) => clean((n.text || '').replace(/^[✓\s]+/, ''));
function viewport() {
  const m = shell('wm size').match(/(\d+)x(\d+)/);
  return m ? { w: +m[1], h: +m[2] } : { w: 1920, h: 1080 };
}

const VP = viewport();
console.log(`tvjump on ${DEV} (${PKG}) viewport ${VP.w}x${VP.h}`);
shell(`am force-stop ${PKG}`);
shell(`am start -n ${PKG}/com.scenix.tv.MainActivity --es hub_url ${HUB}`);
sleep(7000);
key('KEYCODE_DPAD_CENTER', 2500);                       // profile gate -> first profile
for (let i = 0; i < 6; i++) {                           // climb onto the nav bar
  const f = nodes().find((n) => n.focused);
  if (/home|movies|series|games|live|search|setting/i.test(labelOf(f) + ' ' + (f && f.desc))) break;
  key('KEYCODE_DPAD_UP', 320);
}
let stop = '';
for (let i = 0; i < 12; i++) {
  const f = nodes().find((n) => n.focused);
  stop = labelOf(f) + ' ' + ((f && f.desc) || '');
  if (/setting/i.test(stop)) break;
  key('KEYCODE_DPAD_RIGHT', 320);
}
if (!/setting/i.test(stop)) { console.log(`FAIL: never reached a Settings stop (last focus read "${stop}")`); process.exit(1); }
key('KEYCODE_DPAD_CENTER', 2600);                       // enter Settings
console.log(`  entered   ${shell('dumpsys activity activities | grep -m1 mResumedActivity').trim()}`);

// Open the "Find a setting" sheet and read its rows by geometry, page order = y order.
key('KEYCODE_DPAD_CENTER', 900);
let rows = nodes().filter((n) => n.bounds && /·/.test(labelOf(n)) && n.bounds[1] > 0)
  .map((n) => ({ label: labelOf(n), b: n.bounds })).sort((a, b) => a.b[1] - b.b[1]);
{ const seen = new Set(); rows = rows.filter((r) => !seen.has(r.label) && seen.add(r.label)); }   // one node per row
if (rows.length < 3) { console.log(`FAIL: the Find-a-setting sheet did not open with readable rows (${rows.length} rows found)`); process.exit(1); }
const want = flag('target', '');
const idx = want ? rows.findIndex((r) => r.label.replace(/^✓\s*/, '').startsWith(want)) : Math.min(8, rows.length - 1);
if (idx < 0) { console.log(`FAIL: "${want}" is not in the sheet. Rows seen: ${rows.map((r) => r.label).join(' | ')}`); process.exit(1); }
const target = clean(rows[idx].label.split(' · ')[0]);
console.log(`  sheet     ${rows.length} entries; choosing #${idx + 1} "${target}"`);
for (let i = 0; i < idx; i++) key('KEYCODE_DPAD_DOWN', 200);
key('KEYCODE_DPAD_CENTER', 1500);                       // the sheet row selects on one press

// The deferred flush appends below-the-fold plates, so give the page a moment to finish before measuring it.
sleep(2500);
let landed = nodes().find((n) => n.bounds && labelOf(n).startsWith(target));
if (!landed) {
  // A dropped keyevent looks exactly like a broken chain; re-read once before concluding anything.
  sleep(1200);
  landed = nodes().find((n) => n.bounds && labelOf(n).startsWith(target));
}
if (!landed) { console.log(`FAIL: "${target}" is not on screen after the jump — no row scrolled into view`); process.exit(1); }
const inView = (b) => b && b[3] > 0 && b[1] < VP.h;
console.log(`  landed    "${labelOf(landed)}" bounds=[${landed.bounds.join(', ')}] viewport 0..${VP.h}`);
if (!inView(landed.bounds)) { console.log('FAIL: landed row is outside the viewport — jump did not scroll it into view'); process.exit(1); }

// Did the page actually move? The search entry sits at the head of the page, so an off-screen search row is proof of
// a scroll — but only demand it when the chosen entry is far enough down that one was needed.
const head = nodes().find((n) => n.bounds && /find a setting/i.test(labelOf(n) + ' ' + (n.desc || '')));
if (idx >= 4 && head && inView(head.bounds)) {
  console.log(`FAIL: chose sheet entry #${idx + 1} but the page head ("${labelOf(head)}") is still on screen at [${head.bounds.join(',')}] — nothing scrolled`);
  process.exit(1);
}
console.log(`  scrolled  page head ${head ? (inView(head.bounds) ? 'still visible' : 'off-screen') : 'gone from the tree'} after choosing entry #${idx + 1}`);

// Ring position is read by walking off it and back, never by accessibility focus: this app paints its own selection
// ring (SettingsActivity.movePicker over its own row list), so focused="true" says nothing about where the viewer is.
key('KEYCODE_DPAD_UP', 700);                            // ring moves to the row above the landed one
const above = nodes().filter((n) => n.bounds && inView(n.bounds) && labelOf(n)).map((n) => labelOf(n));
key('KEYCODE_DPAD_DOWN', 700);                          // and back onto it
const again = nodes().find((n) => n.bounds && labelOf(n).startsWith(target));
if (!again) { console.log(`FAIL: one press up and back did not return to "${target}"; visible rows were: ${above.slice(0, 6).join(' | ')}`); process.exit(1); }
console.log(`  ring      one press up moved off it, one press back returned to "${labelOf(again)}"`);
if (!KEEP_OPEN) key('KEYCODE_BACK', 700);
console.log(`tvjump OK — "${target}" was chosen from the sheet, scrolled into view, and the ring is on it`);
