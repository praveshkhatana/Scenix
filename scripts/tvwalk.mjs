#!/usr/bin/env node
/*
 * scripts/tvwalk.mjs — what does walking a long list actually cost?
 *
 * Task-24 found plate allocations living inside `onFocus` callbacks in core/Screens.kt, which means the cost was
 * charged per key press, not per entry. An entry-phase measurement cannot see that at all: nothing is focused
 * between the first frame and the sampling window. This drives the thing a viewer does instead — enter Settings
 * and walk DOWN N times — and reports gfxinfo for exactly that window plus any main-thread stall the probe named
 * during it, so a per-press allocation shows up as jank while walking rather than as an entry span.
 *
 *   ADB=/opt/homebrew/bin/adb DEV=emulator-5554 HUB_URL=http://10.0.2.2:8791 node scripts/tvwalk.mjs --steps 12
 *   ... --screen settings|home        # which list to walk (default settings)
 *   ... --gap <ms>                    # probe threshold for naming stalls (default 24)
 *   ... --ms <budget>                  # span floor for naming per-press work (default: the app's own 4ms)
 *   ... --profile <id>                # open Browse inside that household instead of stopping at the picker
 */
import { spawnSync } from 'node:child_process';
import { requireDevice } from './tv-device.mjs';
const ADB = process.env.ADB || 'adb';
const DEV = process.env.DEV || 'emulator-5554';

// The device this run is about to measure has to be attached, or there is no report to give.
// See scripts/tv-device.mjs: a bench run that prints a table of "unknown" rows against a
// television nobody switched on is a claim about a screen that was never touched.
requireDevice(DEV, { adb: ADB, who: 'tvwalk' });
const HUB = process.env.HUB_URL || 'http://10.0.2.2:8791';
const PKG = process.env.PKG || 'com.scenix.tv.debug';
const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv.length > i + 1 ? argv[i + 1] : d; };
const STEPS = parseInt(flag('steps', '12'), 10);
const SCREEN = flag('screen', 'settings');
const GAP = flag('gap', '24');
const INTO = flag('into', '');   // D-pad to a labelled row first, for second-level screens
const INTO_STEPS = parseInt(flag('into-steps', '80'), 10);

const adb = (...a) => { const r = spawnSync(ADB, ['-s', DEV, ...a], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }); return (r.stdout || '') + (r.stderr || ''); };
const sh = (c) => adb('shell', c);
const sleep = (ms) => spawnSync('/bin/sleep', [(ms / 1000).toFixed(3)]);
const key = (k, s = 200) => { sh(`input keyevent ${k}`); sleep(s); };
// One uiautomator read for a labelled control: text attribute first (this app prefixes picker rows with a
// check glyph and suffixes them with group/panel words), then content-desc. Returns viewport-centre coords.
function findNode(want) {
  sh('uiautomator dump /sdcard/tvwalk.xml >/dev/null 2>&1');
  const xml = sh('cat /sdcard/tvwalk.xml').replace(/\r/g, '');
  const re = /<node[^>]*>/g; let m;
  const needle = want.toLowerCase();
  while ((m = re.exec(xml))) {
    const tag = m[0];
    const text = (tag.match(/text="([^"]*)"/) || ['', ''])[1];
    const desc = (tag.match(/content-desc="([^"]*)"/) || ['', ''])[1];
    const b = (tag.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/) || []).slice(1).map(Number);
    if (b.length !== 4) continue;
    const label = (text + ' ' + desc).toLowerCase();
    if (!label.includes(needle)) continue;
    if (b[3] - b[1] <= 0 || b[2] - b[0] <= 0) continue;
    return { text: text || desc, x: Math.round((b[0] + b[2]) / 2), y: Math.round((b[1] + b[3]) / 2) };
  }
  return null;
}

// One uiautomator read answers a question focusLabel alone cannot: this app paints rows as nested views, so the
// focused node often carries no text at all while its row's label sits on a child. A labelled row counts as
// reached when the node holding the label is inside the bounds of whatever holds focus.
function focusedMatch(want) {
  sh('uiautomator dump /sdcard/tvwalk.xml >/dev/null 2>&1');
  const xml = sh('cat /sdcard/tvwalk.xml').replace(/\r/g, '');
  const nodes = [...xml.matchAll(/<node\b[^>]*>/g)].map((m) => m[0]);
  const bounds = (s) => { const b = (s.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/) || []).slice(1).map(Number); return b.length === 4 ? b : null; };
  const labelOf = (s) => ((s.match(/text="([^"]*)"/) || ['', ''])[1] + ' ' + (s.match(/content-desc="([^"]*)"/) || ['', ''])[1]).trim();
  const needle = want.toLowerCase();
  let hit = null, foc = null;
  for (const s of nodes) {
    const b = bounds(s); if (!b) continue;
    if (/focused="true"/.test(s)) foc = { b, label: labelOf(s) };
    if (labelOf(s).toLowerCase().includes(needle) && !hit) hit = { b, label: labelOf(s) };
  }
  if (!hit) return { found: false, focused: foc ? foc.label : '' };
  // Containment alone is too strict and equality too loose: this app focuses a container whose child carries the
  // text, but some rows focus the text view inside a smaller highlight box. Overlap of the two bounds is what says
  // "the labelled row is the one holding focus", in whichever nesting direction the layout happens to go.
  let found = false;
  if (foc) {
    const ix = Math.max(0, Math.min(hit.b[2], foc.b[2]) - Math.max(hit.b[0], foc.b[0]));
    const iy = Math.max(0, Math.min(hit.b[3], foc.b[3]) - Math.max(hit.b[1], foc.b[1]));
    const small = Math.max(1, Math.min((hit.b[2] - hit.b[0]) * (hit.b[3] - hit.b[1]), (foc.b[2] - foc.b[0]) * (foc.b[3] - foc.b[1])));
    found = (ix * iy) / small > 0.5;
  }
  return { found, label: hit.label, focused: foc ? foc.label : '' };
}

function focusLabel() {
  sh('uiautomator dump /sdcard/tvwalk.xml >/dev/null');
  const xml = sh('cat /sdcard/tvwalk.xml').replace(/\r/g, '');
  const n = [...xml.matchAll(/<node\b[^>]*>/g)].map((m) => m[0]).find((s) => /focused="true"/.test(s)) || '';
  return (n.match(/content-desc="([^"]*)"/) || [])[1] || (n.match(/text="([^"]*)"/) || [])[1] || '';
}
// `--screen profiles` is the picker itself (ManageProfilesActivity), which every list-screen lever reaches first:
// Screens.row/haloRow/pickerRow serve Settings, Profiles, Categories, Addons, Live, System and SourcePacks — but
// NOT Browse's rails, which build cards elsewhere. So a Home walk is the control for "did not regress", and a
// profiles/settings walk is where a per-focus-change saving should actually show.
function toScreen() {
  if (SCREEN === 'profiles') { sleep(1200); return; }
  // A screen the app can be moved to directly, once the process already holds a hub connection. Categories is
  // one of the surfaces built by core/Screens.row (grep: CategoriesActivity, plus every addRow caller), which is
  // where the per-focus-change plate cost actually lived — SettingsActivity has its own row builder and does not.
  // Sub-screens reached by label, because they are not exported: CategoriesActivity is opened from a Settings
  // row (SettingsActivity:918), so the only way onto it is the way a viewer gets there. `--into` taps the row
  // whose text matches, which is also how anyone else walks a second-level list on this app.
  if (INTO) {
    // Reached the way a viewer reaches it — DOWN until that row reports focus, then CENTER. `input tap` is not
    // an option here: the BRAVIA panel never delivers it to the app's input dispatcher, so a tap-based search
    // silently measures whatever happened to hold focus instead of the list you meant to walk.
    // The settings list is paged by a category strip, so pressing DOWN forever only walks one page and can never
    // reach the row you named. When DOWN stops changing what holds focus, move to the next page with RIGHT.
    let label = '', last = '', stuck = 0, presses = 0, m = { found: false, label: '', focused: '' };
    for (; presses < INTO_STEPS; presses++) {
      m = focusedMatch(INTO);
      label = m.focused || focusLabel() || '';
      if (m.found) break;
      // Stalling usually means the end of this page. Move one page along the category strip, then come back down
      // to the top of it, so the scan covers every page instead of wandering the strip itself.
      if (label === last) { stuck++; if (stuck >= 2) { key('KEYCODE_DPAD_RIGHT', 400); key('KEYCODE_DPAD_DOWN', 400); stuck = 0; last = ''; continue; } }
      else { stuck = 0; }
      last = label;
      key('KEYCODE_DPAD_DOWN', 300);
    }
    if (!m.found) {
      console.log(`  NO DATA   no focused row matching "${INTO}" within ${INTO_STEPS} DOWN presses (last focus: "${label.slice(0, 40)}")`); process.exit(2);
    }
    console.log(`  into      row "${(m.label || label).slice(0, 44)}" holds focus after ${i} presses, pressing CENTER`);
    key('KEYCODE_DPAD_CENTER', 4500);
    console.log(`  landed    foreground window: ${(sh('dumpsys window | grep -m1 mCurrentFocus').match(/([A-Za-z]+Activity)/) || [])[1] || '?'}`);
    return;
  }
  for (let i = 0; i < 6; i++) { if (/home|movies|series|games|live|search|setting/i.test(focusLabel())) break; key('KEYCODE_DPAD_UP', 320); }
  for (let i = 0; i < 14; i++) { if (new RegExp(SCREEN, 'i').test(focusLabel())) break; key('KEYCODE_DPAD_RIGHT', 320); }
  key('KEYCODE_DPAD_CENTER', 3000);
}

const ABL = flag('abl', '');
// Props are read once per process, so every arm below force-stops and relaunches; --abl is how one
// installed build gives two arms (e.g. --abl platememo restores per-focus-change plate allocation).
const MS = flag('ms', '');
sh(`setprop debug.scenix.perf 1`); sh(`setprop debug.scenix.perf.gap ${GAP}`);
if (MS) sh(`setprop debug.scenix.perf.ms ${MS}`);   // lowers the span floor so per-press work prints at all
sh(`setprop debug.scenix.abl ${ABL ? ABL.replace(/ /g, '') : '""'}`);
if (ABL) console.log(`tvwalk: ablating ${ABL} (debug.scenix.abl) — this run is NOT comparable with an unablated one`);
sh('logcat -c');
// A cold start stops at the profile picker and a bare Browse redirects back to it, so a Home walk with no
// --profile would measure the picker's list instead. With --profile <id> we open Browse inside that household and
// skip the CENTER press entirely — on Home that press would activate whatever card holds focus.
const PROFILE = flag('profile', '');
// Only MainActivity reads `--es hub_url` (MainActivity:197); BrowseActivity ignores it and falls back to the
// stored hub candidates, which is how a Browse-launched walk silently ends up on "Failed to connect to …:8789"
// with nothing rendering. So always enter through MainActivity and answer the picker with the D-pad.
sh(`am force-stop ${PKG}`);
sh(`am start -n ${PKG}/com.scenix.tv.MainActivity --es hub_url ${HUB}`); sleep(7000);
// The picker IS the profiles surface, so answering it would walk past the thing being measured.
if (SCREEN !== 'profiles') key('KEYCODE_DPAD_CENTER', 2500);   // profile gate -> first profile
toScreen();
const where = sh('dumpsys window | grep -m1 mCurrentFocus').replace(/\r/g, '');
console.log(`tvwalk on ${DEV}, walking ${SCREEN} in ${(where.match(/([A-Za-z]+Activity)/) || [])[1] || '?'} with ${STEPS} presses`);

// `--heap` reads the Java heap before and after the presses only. gfxinfo tells you whether a frame was late,
// which on a 2 GB panel moves 14 points run-to-run for identical input; a heap delta asks the narrower question
// "did walking allocate objects", which is what a per-focus-change allocation actually is. It says nothing about
// whether that allocation caused the jank — the histogram does that.
const heapKb = () => { const m = sh(`dumpsys meminfo ${PKG}`).match(/Java Heap:\s*(\d+)/); return m ? parseInt(m[1], 10) : NaN; };
const HEAP = argv.includes('--heap');
const heapBefore = HEAP ? heapKb() : NaN;
if (HEAP) console.log(`  heap      java heap before the walk: ${heapBefore} kB`);
sh(`dumpsys gfxinfo ${PKG} reset`);
const mark = sh('logcat -d -s ScenixPerf:I *:S').replace(/\r/g, '').split('\n').length;
for (let i = 0; i < STEPS; i++) key('KEYCODE_DPAD_DOWN', 140);   // a viewer moving through a long list
sleep(1200);
if (HEAP) console.log(`  heap      java heap after ${STEPS} presses: ${heapKb()} kB  (delta ${heapKb() - heapBefore} kB)`);
const gfx = sh(`dumpsys gfxinfo ${PKG}`).replace(/\r/g, '');
// Same line shapes tvjank parses (this build writes `Janky frames: 30 (73.17%)` and `Number Slow UI thread:`);
// the shorter forms appear on other releases, so both are tried. Percentiles come from the Profile block.
const num = (re) => { const m = gfx.match(re); return m ? parseFloat(m[1]) : NaN; };
const total = num(/Total frames rendered: (\d+)/);
const janky = num(/^Janky frames: \d+ \(([\d.]+)%\)/m);
const p50 = num(/^50th percentile: (\d+(?:\.\d+)?)ms/m), p90 = num(/^90th percentile: (\d+(?:\.\d+)?)ms/m);
const p95 = num(/^95th percentile: (\d+(?:\.\d+)?)ms/m);
const gp50 = num(/^50th gpu percentile: (\d+(?:\.\d+)?)ms/m);
const missed = num(/Number Missed Vsync: (\d+)/), slowUI = num(/Number Slow UI thread: (\d+)/);
const slowUp = num(/Number Slow bitmap uploads: (\d+)/), issue = num(/Number Slow issue draw commands: (\d+)/);
// No frames means gfxinfo never sampled this window, and its percentile lines then print the placeholder 4950ms —
// reading those as measurements is how a dead hub looks like a GPU stall.
if (!(total > 0)) {
  const err = sh('logcat -d -s ScenixHub:I *:S').replace(/\r/g, '');
  const onErr = /Failed to connect|No route/.test(sh('uiautomator dump /sdcard/e.xml >/dev/null; cat /sdcard/e.xml'));
  console.log(`  NO DATA   0 frames sampled; gfxinfo percentiles above are its placeholder, not measurements` +
    (onErr ? ` — the app is sitting on a connection-failure screen (hub ${HUB} unreachable?)` : ''));
  for (const p of ['debug.scenix.perf', 'debug.scenix.perf.gap', 'debug.scenix.perf.ms', 'debug.scenix.abl']) sh(`setprop ${p} ''`);
  process.exit(2);
}
console.log(`  walk      janky ${janky}% of ${total} frames   cpu p50 ${p50}ms p90 ${p90}ms p95 ${p95}ms   gpu p50 ${gp50}ms`);
console.log(`  reasons   missed-vsync ${missed} slow-ui ${slowUI} slow-uploads ${slowUp} slow-issue ${issue}`);

const lines = sh('logcat -d -s ScenixPerf:I *:S').replace(/\r/g, '').split('\n').slice(mark).filter((l) => l.includes('ScenixPerf: '));
// Print the probe line itself: the attribution text is what names the cost, and a hand-rolled capture group
// silently dropped `inside=none` / the covered total on the panel.
const gaps = lines.filter((l) => /(late|busy) [\d.]+ms/.test(l))
  .map((l) => ({ ms: parseFloat((l.match(/(?:late|busy) ([\d.]+)ms/) || [])[1] || '0'), line: l.slice(l.indexOf('ScenixPerf: ') + 11).trim() }));
gaps.sort((a, b) => b.ms - a.ms);
console.log(`  probe     ${gaps.length} stall(s) named during the walk (gap >= ${GAP}ms)`);
for (const g of gaps.slice(0, 5)) console.log(`            ${g.line.slice(0, 170)}`);
for (const p of ['debug.scenix.perf', 'debug.scenix.perf.gap', 'debug.scenix.perf.ms', 'debug.scenix.abl']) sh(`setprop ${p} ''`);
process.exit(Number.isFinite(janky) ? 0 : 1);
