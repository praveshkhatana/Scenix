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
 *   ... --profile <id>                # open Browse inside that household instead of stopping at the picker
 */
import { spawnSync } from 'node:child_process';
const ADB = process.env.ADB || 'adb';
const DEV = process.env.DEV || 'emulator-5554';
const HUB = process.env.HUB_URL || 'http://10.0.2.2:8791';
const PKG = process.env.PKG || 'com.scenix.tv.debug';
const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv.length > i + 1 ? argv[i + 1] : d; };
const STEPS = parseInt(flag('steps', '12'), 10);
const SCREEN = flag('screen', 'settings');
const GAP = flag('gap', '24');

const adb = (...a) => { const r = spawnSync(ADB, ['-s', DEV, ...a], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }); return (r.stdout || '') + (r.stderr || ''); };
const sh = (c) => adb('shell', c);
const sleep = (ms) => spawnSync('/bin/sleep', [(ms / 1000).toFixed(3)]);
const key = (k, s = 200) => { sh(`input keyevent ${k}`); sleep(s); };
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
  for (let i = 0; i < 6; i++) { if (/home|movies|series|games|live|search|setting/i.test(focusLabel())) break; key('KEYCODE_DPAD_UP', 320); }
  for (let i = 0; i < 14; i++) { if (new RegExp(SCREEN, 'i').test(focusLabel())) break; key('KEYCODE_DPAD_RIGHT', 320); }
  key('KEYCODE_DPAD_CENTER', 3000);
}

sh(`setprop debug.scenix.perf 1`); sh(`setprop debug.scenix.perf.gap ${GAP}`); sh('logcat -c');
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

sh(`dumpsys gfxinfo ${PKG} reset`);
const mark = sh('logcat -d -s ScenixPerf:I *:S').replace(/\r/g, '').split('\n').length;
for (let i = 0; i < STEPS; i++) key('KEYCODE_DPAD_DOWN', 140);   // a viewer moving through a long list
sleep(1200);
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
  for (const p of ['debug.scenix.perf', 'debug.scenix.perf.gap']) sh(`setprop ${p} ''`);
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
for (const p of ['debug.scenix.perf', 'debug.scenix.perf.gap']) sh(`setprop ${p} ''`);
process.exit(Number.isFinite(janky) ? 0 : 1);
