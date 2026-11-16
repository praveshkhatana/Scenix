#!/usr/bin/env node
/*
 * scripts/tvjank.mjs — is the browse UI actually dropping frames, and on which screen?
 *
 * "The app feels sluggish" is not a metric. This walks the real UI with real key events on a real
 * device and reads the numbers Android already keeps: `dumpsys gfxinfo` per screen (janky %, frame
 * percentiles, Missed Vsync / Slow UI thread / Slow issue draw commands, the GPU histogram) plus the
 * app's own in-process frame probe (`core/PerfProbe.kt`, armed by `debug.scenix.perf`), which says
 * WHICH stage of a late frame was late — input, animation, layout, draw, sync, issue, swap — and
 * prices individual pieces of UI work (`card.create`, `card.bind`, `tile.build …`) instead of
 * averaging them away.
 *
 *   node scripts/tvjank.mjs                              # boot, home, shelf, detail, search
 *   node scripts/tvjank.mjs --phases boot,home --steps 12
 *   node scripts/tvjank.mjs --phases boot,home,settings   # Settings is native; Search is not
 *   node scripts/tvjank.mjs --json /tmp/jank.json --shots /tmp/shots
 *   node scripts/tvjank.mjs --compare /tmp/jank-before.json     # print the delta per phase
 *   node scripts/tvjank.mjs --abl "stage,veil"                  # ablate one variable at a time
 *
 * Environment: DEV (adb serial), PKG (default com.scenix.tv.debug — the debug variant only),
 * HUB_URL (the hub the TV should browse), ADB (path to adb), DETAIL_ID, QUERY.
 * Dependency-free: node built-ins plus adb.
 *
 * Two measurement paths, on purpose: Home / a shelf / Detail are native view hierarchies and are read
 * through gfxinfo + uiautomator. Search and Settings on TV are hub-rendered WEB pages with no native
 * view tree, so uiautomator sees nothing there and gfxinfo counts almost no frames; for those screens
 * `dumpsys SurfaceFlinger --latency <surface>` or CDP is the right instrument. The harness says when a
 * phase landed on a web surface instead of pretending the numbers mean the same thing.
 */
'use strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { requireDevice } from './tv-device.mjs';

const { writeFileSync, existsSync, mkdirSync } = fs;

/* ------------------------------------------------------------------ config ---- */
const raw = process.argv.slice(2);
const opt = (name) => {
  const i = raw.indexOf('--' + name);
  return i >= 0 && i + 1 < raw.length ? raw[i + 1] : undefined;
};
const flag = (name, dflt) => { const v = opt(name); return v === undefined ? dflt : v; };

const DEV = process.env.DEV || 'emulator-5554';
const PKG = process.env.PKG || 'com.scenix.tv.debug';
const HUB = process.env.HUB_URL || 'http://10.0.2.2:8791';
const ADB = process.env.ADB || 'adb';

// The device this run is about to measure has to be attached, or there is no report to give.
// See scripts/tv-device.mjs: a bench run that prints a table of "unknown" rows against a
// television nobody switched on is a claim about a screen that was never touched.
requireDevice(DEV, { adb: ADB, who: 'tvjank' });
const STEPS = Math.max(1, parseInt(flag('steps', '6'), 10));
// Household profile id to launch straight into Browse with; without it a cold start answers the picker.
const PROFILE = flag('profile', '');
const PHASES = (flag('phases', 'boot,home,shelf,detail,search')).split(',').map((s) => s.trim()).filter(Boolean);
const JSON_OUT = opt('json');
const COMPARE = opt('compare');
const SHOTS = opt('shots');
const NOPERF = raw.includes('--noperf');
const ABL = flag('abl', '');
const DETAIL_ID = process.env.DETAIL_ID || 'imdb:tt7526136';
const QUERY = process.env.QUERY || 'heart';

/* ------------------------------------------------------------------ plumbing ---- */
function adb(...args) {
  const r = spawnSync(ADB, ['-s', DEV, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return (r.stdout || '') + (r.stderr || '');
}
function shell(cmd) { return adb('shell', cmd); }
function sleep(ms) { spawnSync('/bin/sleep', [(ms / 1000).toFixed(3)]); }
function key(code, settle = 260) { shell(`input keyevent ${code}`); sleep(settle); }
function shot(name) {
  if (!SHOTS) return;
  if (!existsSync(SHOTS)) mkdirSync(SHOTS, { recursive: true });
  const r = spawnSync(ADB, ['-s', DEV, 'exec-out', 'screencap', '-p'], { maxBuffer: 64 * 1024 * 1024 });
  if (r.stdout && r.stdout.length) writeFileSync(`${SHOTS}/${name}.png`, r.stdout);
}
function topActivity() {
  const w = shell('dumpsys activity activities');
  const m = w.match(/mResumedActivity[^\n]*?\s([\w.]+\/[\w.$]+)/) ||
    shell('dumpsys window').match(/mCurrentFocus=Window\{[^ ]+ [^ ]+ ([\w.]+\/[\w.$]+)/);
  return m ? m[1] : '';
}
function waitForActivity(simpleName, budgetMs = 45000) {
  // "How long until Home is on screen" is a number the viewer feels, so it gets a generous window and
  // a second chance at the profile gate rather than one fixed sleep.
  let waited = 0, gatePresses = 0;
  while (waited < budgetMs) {
    if (topActivity().endsWith('.' + simpleName)) return waited;
    if (waited > 0 && waited % 8000 === 0 && gatePresses < 2) { gatePresses++; key('KEYCODE_DPAD_CENTER', 300); }
    sleep(500); waited += 500;
  }
  return -1;
}

/* ------------------------------------------------------- app-side probe arm ---- */
// The in-process frame listener and the span timers read these properties once per process, so they
// have to be set before the app starts. Only a debuggable build honours them.
function armProbe() {
  const gap = flag('gap', ''); if (gap) shell(`setprop debug.scenix.perf.gap ${gap}`);

  if (NOPERF) return;
  shell('setprop debug.scenix.perf 1');
  shell('setprop debug.scenix.perf.every 40');
}
function gfxReset() { adb('shell', 'dumpsys', 'gfxinfo', PKG, 'reset'); shell('logcat -c'); }
function gfxDumpSafe() {
  const t = adb('shell', 'dumpsys', 'gfxinfo', PKG);
  return t.includes('Total frames rendered') ? t
    : 'Total frames rendered: 0\nJanky frames: 0 (0.0%)\n50th percentile: 0ms\n90th percentile: 0ms\n95th percentile: 0ms\nGPU HISTOGRAM: ';
}

/* ---------------------------------------------------------------- gfxinfo ---- */
function parseGfx(text) {
  const num = (re) => { const m = text.match(re); return m ? parseInt(m[1], 10) : 0; };
  const pct = (re) => { const m = text.match(re); return m ? parseFloat(m[1]) : 0; };
  const hist = (which) => {
    const head = text.match(new RegExp(`${which} HISTOGRAM:([\\s\\S]*)`));
    const out = {};
    if (!head) return out;
    for (const pair of head[1].trim().split(/\s+/)) {
      const kv = pair.split('=');
      if (kv.length === 2) out[kv[0]] = parseInt(kv[1], 10) || 0;
    }
    return out;
  };
  const gpuHist = hist('GPU');
  return {
    frames: num(/Total frames rendered: (\d+)/),
    janky: num(/^Janky frames: (\d+) \(/m),
    jankyPct: pct(/^Janky frames: \d+ \(([\d.]+)%\)/m),
    p50: pct(/^50th percentile: (\d+(?:\.\d+)?)ms/m),
    p90: pct(/^90th percentile: (\d+(?:\.\d+)?)ms/m),
    p95: pct(/^95th percentile: (\d+(?:\.\d+)?)ms/m),
    missedVsync: num(/Number Missed Vsync: (\d+)/),
    highInput: num(/Number High input latency: (\d+)/),
    slowUi: num(/Number Slow UI thread: (\d+)/),
    slowUpload: num(/Number Slow bitmap uploads: (\d+)/),
    slowDraw: num(/Number Slow issue draw commands: (\d+)/),
    deadlineMissed: num(/Number Frame deadline missed: (\d+)/),
    gpuP50: pct(/^50th gpu percentile: (\d+(?:\.\d+)?)ms/m),
    gpuP90: pct(/^90th gpu percentile: (\d+(?:\.\d+)?)ms/m),
    gpuP95: pct(/^95th gpu percentile: (\d+(?:\.\d+)?)ms/m),
    // The GPU histogram's buckets are keyed by their upper bound in ms, and its TOP bucket is
    // open-ended but labelled with the sentinel "4950ms". dumpsys then quotes that label as the
    // percentile whenever enough frames sit above 25 ms: it is a floor, not a measurement. With no
    // frames sampled at all the whole ladder still prints, so every gpu number is only trusted when
    // gpuSamples > 0.
    gpuHist,
    gpuSamples: Object.values(gpuHist).reduce((a, v) => a + v, 0),
    // The GPU ladder's last bucket is open-ended but carries the label "4950ms", so counting labels >= 1000
    // silently calls every overflow frame a whole second of GPU work. over1s now means only the finite
    // 1000..4900 buckets; the overflow sits in gpuOpenBucket, where all we know is "longer than 25ms".
    gpuOver1s: Object.entries(gpuHist).filter(([k]) => parseInt(k, 10) >= 1000 && !k.startsWith('4950')).reduce((a, [, v]) => a + v, 0),
    gpuOpenBucket: gpuHist['4950ms'] || 0,
    views: num(/\n\s*(\d+) views,/),
    renderNodesKb: (() => { const m = text.match(/([\d.]+) kB of render nodes/); return m ? parseFloat(m[1]) : 0; })(),
  };
}
function gpuStat(v) { return v >= 1000 ? '>25ms+' : `${v}ms`; }
function gpuNote(stats) {
  if (stats.frames === 0 || stats.gpuSamples === 0) return 'gpu: no samples';
  const big = Object.entries(stats.gpuHist || {}).filter(([k, v]) => v > 0 && parseInt(k, 10) >= 250);
  return big.length ? `gpu>=250ms ${big.map(([k, v]) => `${k} x${v}`).join(', ')}` : 'gpu>=250ms none';
}
function logStats() {
  const out = adb('shell', 'logcat', '-d');
  let lines = 0, worst = 0;
  const displayed = [];
  for (const line of out.split('\n')) {
    const m = line.match(/Skipped (\d+) frames!/);
    if (m) { lines++; worst = Math.max(worst, parseInt(m[1], 10)); }
    // ActivityTaskManager prices one screen appearing: "Displayed com.scenix.tv.debug/...SettingsActivity:
    // +1s234ms". For a screen entered ONCE that is the number a person feels, and unlike frame statistics it
    // does not depend on how many frames happened to be sampled — which is why a janky percentage over 16
    // frames was useless for Settings. FrameMetrics also cannot see work done before the first frame exists
    // (inflate, QR encode), and this line can.
    const dm = line.match(/Displayed ([\w./$]+)(?: for user \d+)?: \+(?:(\d+)s)?(\d+)ms/);
    if (dm) displayed.push({ activity: dm[1], ms: parseInt(dm[2] || '0', 10) * 1000 + parseInt(dm[3], 10) });
  }
  return { skippedFrameLines: lines, skippedWorst: worst, daveyLines: (out.match(/Davey! duration=/g) || []).length, displayed };
}

/* ------------------------------------------------------------ probe parsing ---- */
function perfReport(limit = 12) {
  const out = adb('shell', 'logcat', '-d', '-s', 'ScenixPerf:I', '*:S');
  const spans = new Map();
  const steps = new Map();
  const rows = new Map();
  const summaries = [];
  let framesOverBudget = 0;
  const worstFrames = [];
  const gaps = [];
  const waits = [];   // app-side named waits, priced before any frame exists

  for (const line of out.split('\n')) {
    const sp = line.match(/span (.+?) ([\d.]+)ms$/);
    if (sp) {
      const cur = spans.get(sp[1]) || { label: sp[1], count: 0, totalMs: 0, maxMs: 0 };
      cur.count++; cur.totalMs += parseFloat(sp[2]); cur.maxMs = Math.max(cur.maxMs, parseFloat(sp[2]));
      spans.set(sp[1], cur);
      // A shelf appearing on screen is one event the viewer sees as a hitch: it costs N tiles built
      // back to back. Group those builds by the row they belong to and price the whole row — done
      // here, while the line is in hand, because every span line is claimed by this branch first.
      const cr = sp[1].match(/^card\.create (\S+) style=\S+$/);
      if (cr) {
        const r = rows.get(cr[1]) || { row: cr[1], tiles: 0, totalMs: 0, maxMs: 0 };
        r.tiles++; r.totalMs += parseFloat(sp[2]); r.maxMs = Math.max(r.maxMs, parseFloat(sp[2]));
        rows.set(cr[1], r);
      }
      continue;
    }
    const sm = line.match(/summary (.*)$/);
    if (sm) summaries.push(sm[1]);
    // The probe's own answer to UNKNOWN_DELAY_DURATION: how long the main thread went without a frame
    // callback, and which spans held it. delay= has no owner; these lines do.
    const gp = line.match(/(?:late|busy|gap) ([\d.]+)ms inside=(.*?)(?: covered=([\d.]+)ms uncovered=([\d.]+)ms)?(?: open=\[(.*)\])?$/);
    if (gp) {
      gaps.push({
        // Which of the two shapes the probe used: a callback that started behind its vsync (`late`) or the thread
        // being occupied between callbacks (`busy`, where a resynced-but-huge frame hides). They mean different
        // things and the old single wording called both "no frame callback".
        kind: /(^| )busy /.test(line) ? 'busy' : 'late',
        ms: parseFloat(gp[1]), inside: gp[2],
        coveredMs: gp[3] ? parseFloat(gp[3]) : null,
        uncoveredMs: gp[4] ? parseFloat(gp[4]) : null,
        open: gp[5] || '',
      });
    }
    const wt = line.match(/wait ([\w.]+) ([\d.]+)ms$/);
    if (wt) waits.push({ label: wt[1], ms: parseFloat(wt[2]) });
    const st = line.match(/step ([\w.]+) ([\d.]+)ms$/);
    if (st) {
      const cur = steps.get(st[1]) || { label: st[1], count: 0, totalMs: 0, maxMs: 0 };
      cur.count++; cur.totalMs += parseFloat(st[2]); cur.maxMs = Math.max(cur.maxMs, parseFloat(st[2]));
      steps.set(st[1], cur);
    }
    if (/ frame /.test(line) && / total=/.test(line)) {
      framesOverBudget++;
      const grab = (k) => { const m = line.match(new RegExp(k + '=([\\d.]+)ms')); return m ? parseFloat(m[1]) : null; };
      const t = grab('total') || 0;
      // Keep the bucket split as numbers, not just the printed line. Whether a lost frame went to
      // layout/draw (inflating views) or to none of the buckets (CPU work the frame listener cannot
      // attribute — encoding a QR, building a model) is exactly what an A/B of deferrals has to move,
      // and it is not recoverable from the printed line once the logcat buffer rolls over.
      const f = { t, line: (line.match(/total=.*/) || [''])[0] };
      // delay and gpu are recorded but NOT summed into the attributed total: they are what the frame was
      // waiting for and what the GPU spent, not stages of this process's CPU work.
      for (const k of ['input', 'anim', 'layout', 'draw', 'sync', 'issue', 'swap', 'delay', 'gpu']) {
        const m = line.match(new RegExp(' ' + k + '=([\\d.]+)ms'));
        if (m) f[k] = parseFloat(m[1]);
      }
      // delay is queue wait before this frame began, not work by us — subtract it too, or
      // "unattributed" just re-reports the delay number and looks like a finding.
      const attributed = ['input', 'anim', 'layout', 'draw', 'sync', 'issue', 'swap', 'delay'].reduce((a, k) => a + (f[k] || 0), 0);
      f.unattributed = +(t - attributed).toFixed(1);
      worstFrames.push(f);
    }
  }
  if (summaries.length) {
    console.log('  probe   (ScenixPerf, per screen — where a lost frame actually went)');
    for (const s of summaries.slice(-6)) console.log('     ' + s);
  }
  const rowList = [...rows.values()].sort((a, b) => b.totalMs - a.totalMs);
  if (rowList.length) {
    console.log('  probe   row pop-in cost (tiles built back-to-back when a shelf appears):');
    for (const r of rowList.slice(0, 8)) {
      console.log(`     ${r.totalMs.toFixed(0).padStart(6)}ms  ${String(r.tiles).padStart(3)} tiles  max ${r.maxMs.toFixed(1).padStart(7)}ms  ${r.row}${r.totalMs > 60 ? '   <-- over the 60ms/row budget' : ''}`);
    }
  }
  const stepList = [...steps.values()].sort((a, b) => b.totalMs - a.totalMs);
  if (stepList.length) {
    console.log('  probe   inside one tile build (per child, only work over its own budget logged):');
    for (const x of stepList.slice(0, limit)) console.log(`     ${x.totalMs.toFixed(0).padStart(6)}ms  x${String(x.count).padStart(4)}  max ${x.maxMs.toFixed(1).padStart(7)}ms  ${x.label}`);
  }
  const list = [...spans.values()].sort((a, b) => b.totalMs - a.totalMs).slice(0, limit);
  if (list.length) {
    console.log('  probe   main-thread spans over budget (label, count, total ms, worst single):');
    for (const x of list) console.log(`     ${x.totalMs.toFixed(0).padStart(6)}ms  x${String(x.count).padStart(4)}  max ${x.maxMs.toFixed(1).padStart(7)}ms  ${x.label}`);
  }
  gaps.sort((a, b) => b.ms - a.ms);
  if (waits.length) {
    console.log(`  probe   named wait(s) reported by the app itself (before any frame exists, so no stage column can show them): ${waits.map((w) => `${w.label} ${w.ms}ms`).join(', ')}`);
  }
  if (gaps.length) {
    const nBusy = gaps.filter((x) => x.kind === 'busy').length;
    console.log(`  probe   ${gaps.length} main-thread stall(s): ${gaps.length - nBusy} callback(s) started behind their vsync, ${nBusy} stretch(es) of work between callbacks — worst (this is what delay= never explains):`);
    for (const g of gaps.slice(0, 6)) {
      console.log(`     ${g.ms.toFixed(0).padStart(6)}ms  inside ${g.inside}${g.open ? `  [still open: ${g.open}]` : ''}`);
      if (g.uncoveredMs !== null) console.log(`             covered ${g.coveredMs}ms, unattributed ${g.uncoveredMs}ms`);
    }
  }
  if (worstFrames.length) {
    worstFrames.sort((a, b) => b.t - a.t);
    console.log(`  probe   ${framesOverBudget} frame(s) over budget, worst:`);
    for (const f of worstFrames.slice(0, 4)) console.log('     ' + f.line);
  }
  return {
    spanCount: [...spans.values()].reduce((a, x) => a + x.count, 0),
    framesOverBudget,
    worstFrames: worstFrames.slice(0, 6),
    gaps: gaps.slice(0, 8), waits,
    spans, steps, rows, summaries,
  };
}

/* ------------------------------------------------------ uiautomator focus ---- */
// The top bar's stops differ per pack and per add-on (Live TV only exists when the hub offers it), so
// a hardcoded "press RIGHT four times" walk breaks. Read where focus actually is and step toward the
// stop by its content description instead.
function uiNodes() {
  for (let attempt = 0; attempt < 3; attempt++) {
    shell('uiautomator dump /sdcard/tvjank.xml >/dev/null 2>&1');
    const xml = adb('exec-out', 'cat', '/sdcard/tvjank.xml');
    if (xml.includes('<node')) return xml;
    sleep(400);
  }
  return '';
}
function focusedDesc(xml) {
  const m = xml.match(/<node[^>]*focused="true"[^>]*content-desc="([^"]*)"/) ||
    xml.match(/<node[^>]*content-desc="([^"]*)"[^>]*focused="true"/);
  return m ? m[1] : '';
}
/** Walk the top bar with key events until focus sits on a stop whose description matches `rx`. */
function walkToStop(rx, maxSteps = 12) {
  for (let i = 0; i < maxSteps; i++) {
    const desc = focusedDesc(uiNodes());
    if (rx.test(desc)) return desc;
    key('KEYCODE_DPAD_RIGHT', 220);
  }
  const desc = focusedDesc(uiNodes());
  return rx.test(desc) ? desc : null;
}

/* ------------------------------------------------------------------ phases ---- */
const results = [];
function reportPhase(name, perf, stats) {
  stats.rowBuildMs = (perf.rows ? [...perf.rows.values()] : []).reduce((a, r) => a + r.totalMs, 0);
  stats.rowTiles = (perf.rows ? [...perf.rows.values()] : []).reduce((a, r) => a + r.tiles, 0);
  const rowList = perf.rows ? [...perf.rows.values()].sort((a, b) => b.totalMs - a.totalMs) : [];
  stats.worstRow = rowList[0] || null;
  stats.rowPopIn = rowList.slice(0, 12);
  stats.spanTop = [...spansTop(perf)].slice(0, 8);
  stats.worstFrames = perf.worstFrames || [];
  if (stats.displayed && stats.displayed.length) {
    for (const d of stats.displayed) console.log(`  display  ${String(d.activity).split('/').pop()} shown in ${d.ms}ms (ActivityTaskManager, whole-screen one-shot cost)`);
  }
  console.log(`\n== ${name} ===`);
  console.log(`  screen   ${stats.screenBefore}${stats.screenBefore === stats.screen ? '' : ' -> ' + stats.screen}`);
  console.log(`  frames   ${stats.frames}   janky ${stats.janky} (${stats.jankyPct.toFixed(1)}%)   deadline-missed ${stats.deadlineMissed}`);
  console.log(`  cpu p50 ${stats.p50}ms  p90 ${stats.p90}ms  p95 ${stats.p95}ms      gpu p50 ${gpuStat(stats.gpuP50)} p90 ${gpuStat(stats.gpuP90)} p95 ${gpuStat(stats.gpuP95)}`);
  console.log(`  vsync ${stats.missedVsync}  slowUI ${stats.slowUi}  bitmapUpload ${stats.slowUpload}  drawCmd ${stats.slowDraw}  inputLatency ${stats.highInput}  gpu>=1s ${stats.gpuOver1s} gpu>25ms-open ${stats.gpuOpenBucket}  ${gpuNote(stats)}`);
  console.log(`  build    ${stats.rowBuildMs.toFixed(0)}ms of tile construction over ${stats.rowTiles} tile(s)` +
    `${stats.rowTiles === 0 ? ' (nothing new built mid-phase: the page pre-builds its rows)' : ''}` +
    `${stats.worstRow ? `  worst row "${stats.worstRow.row}": ${stats.worstRow.tiles} tiles, ${stats.worstRow.totalMs.toFixed(0)}ms` : ''}`);
  console.log(`  window   ${stats.views} views, ${stats.renderNodesKb} kB render nodes     logcat: ${stats.skippedFrameLines} skipped-frame lines (worst ${stats.skippedWorst})`);
  if (isWebSurface(stats.screen)) {
    console.log('  note     this surface is a hub-rendered web page: no native view tree, so gfxinfo/uiautomator' +
      ' under-count it. Measure it with dumpsys SurfaceFlinger --latency <surface> or CDP.');
  }
  results.push({ phase: name, ...stats });
  shot(name.replace(/[^a-z0-9]+/gi, '_'));
  return stats;
}
function spansTop(perf) {
  return [...(perf.spans || new Map()).values()].sort((a, b) => b.totalMs - a.totalMs).map((x) => ({ label: x.label, count: x.count, totalMs: Math.round(x.totalMs * 10) / 10, maxMs: Math.round(x.maxMs * 10) / 10 }));
}
function isWebSurface(a) { return /WebView|WebActivity|HubActivity|BrowserActivity/.test(a || ''); }

function phase(name, drive) {
  gfxReset();
  const before = topActivity();
  drive();
  const after = topActivity();
  const perf = perfReport();
  const stats = { ...parseGfx(gfxDumpSafe()), ...logStats(), screen: after, screenBefore: before, spanCount: perf.spanCount, framesOverBudget: perf.framesOverBudget };
  return reportPhase(name, perf, stats);
}

/* ------------------------------------------------------------------- walk ---- */
console.log(`tvjank: ${DEV}  pkg ${PKG}  hub ${HUB}  steps ${STEPS}  phases ${PHASES.join(',')}${NOPERF ? '  (probe off)' : ''}`);
armProbe();
shell(`setprop debug.scenix.abl ${ABL ? ABL.replace(/ /g, '') : '""'}`);
if (ABL) console.log(`tvjank: ablating ${ABL} (debug.scenix.abl) — this run is NOT comparable with an unablated one`);

if (!PHASES.includes('boot')) {
  const here = topActivity();
  console.log(`tvjank: boot skipped — expecting ${PKG} already on Home on ${DEV}`);
  if (!here.endsWith('.BrowseActivity')) {
    console.log(`tvjank: WARNING focus is on ${here || 'nothing'}; the walk drives THAT surface, so the numbers below` +
      ' belong to the wrong screen (use --phases boot,... to land on Home first, or --profile <id>' +
      ' to open Browse directly — a cold start always stops at the profile picker, and a bare Browse redirects back to it)');
  }
} else {
  shell(`am force-stop ${PKG}`);
  sleep(800);
  const t0 = Date.now();
  // A cold start always lands on the profile picker, and Browse launched bare redirects back to it — so a run that
  // means to price Home has to say which household it is in. --profile <id> goes straight to Browse with that
  // profile selected; without it, the D-pad CENTER below answers the picker.
  if (PROFILE) adb('shell', 'am', 'start', '-W', '-n', `${PKG}/com.scenix.tv.BrowseActivity`, '--es', 'hub_url', HUB, '--es', 'profile', PROFILE);
  else adb('shell', 'am', 'start', '-W', '-n', `${PKG}/com.scenix.tv.MainActivity`, '--es', 'hub_url', HUB);
  gfxReset();
  sleep(1200);
  if (!PROFILE) key('KEYCODE_DPAD_CENTER', 400);         // profile gate ("Who's watching?") → first profile
  const reached = waitForActivity('BrowseActivity');
  const launchMs = Date.now() - t0;
  sleep(3000);                                     // hero art and the first rails land a beat later
  const perf = perfReport();
  const stats = { ...parseGfx(gfxDumpSafe()), ...logStats(), screen: topActivity(), screenBefore: 'cold start',
    spanCount: perf.spanCount, framesOverBudget: perf.framesOverBudget, homeReachedMs: reached, launchMs };
  console.log(`\n== boot (gate -> home settled) ===\n  reached BrowseActivity after ${reached < 0 ? '>45000' : reached} ms (am start returned in ${launchMs} ms)`);
  reportPhase('boot', perf, stats);
}

if (PHASES.includes('home')) phase('home (vertical walk)', () => {
  for (let i = 0; i < STEPS; i++) { key('KEYCODE_DPAD_DOWN', 620); }
});

if (PHASES.includes('shelf')) phase('shelf (rail LEFT/RIGHT)', () => {
  // One shelf, walked end to end both ways: rail tiles enter and leave the recycling pool here.
  for (let i = 0; i < STEPS; i++) key('KEYCODE_DPAD_RIGHT', 480);
  sleep(700);
  for (let i = 0; i < STEPS; i++) key('KEYCODE_DPAD_LEFT', 480);
  sleep(700);
});

if (PHASES.includes('detail')) phase('detail', () => {
  key('KEYCODE_DPAD_UP', 400);
  key('KEYCODE_DPAD_UP', 400);
  key('KEYCODE_DPAD_CENTER', 2600);                 // the hero opens DetailActivity
  sleep(1200);
  key('KEYCODE_BACK', 900);
});

if (PHASES.includes('search')) phase('search', () => {
  key('KEYCODE_DPAD_UP', 350);
  const stop = walkToStop(/search/i);
  if (!stop) console.log('  NOTE: search bar walk FAILED — this phase measured whatever had focus');
  key('KEYCODE_DPAD_CENTER', 1200);
  shell(`input text ${QUERY}`);
  sleep(2200);
  key('KEYCODE_BACK', 900);
});

/* ------------------------------------------------- pixel-side entry sampling ---- */
// `Displayed +Nms` prices a window's FIRST DRAW, not the first pixels a viewer can read. app-update's ablation on
// emulator-5554 held the page INVISIBLE through 1.2 s of hub wait and ActivityTaskManager still reported +32 ms over
// frames that sampled pure black (mean 0.00). The frame listener cannot see it either: there is no frame to be late.
// So --reveal <ms> samples the actual screen across an entry and reports when it stopped being black. Resolution is
// bounded by screencap itself (~115 ms per sample on the emulator, slower over network adb), which is fine when the
// thing being priced is around a second — and it is why the answer is reported as a range, never a point.
const REVEAL = parseInt(flag('reveal', '0'), 10) || 0;
function revealSample(windowMs, tPress, dir) {
  if (existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  let n = 0;
  while (Date.now() - tPress < windowMs) {
    const t = Date.now() - tPress;
    const r = spawnSync(ADB, ['-s', DEV, 'exec-out', 'screencap', '-p'], { maxBuffer: 64 * 1024 * 1024 });
    if (r.stdout && r.stdout.length) writeFileSync(`${dir}/${String(t).padStart(6, '0')}.png`, r.stdout);
    n++;
  }
  return n;
}
function revealReport(dir) {
  // p99 of a 96x54 grayscale downscale is what decides "visible": a mean can stay under a dark veil while real
  // text exists on screen, and the whole question is whether a viewer can read anything yet.
  const py = [
    'import sys, os',
    'from PIL import Image',
    'for f in sorted(os.listdir(sys.argv[1])):',
    '    im = Image.open(os.path.join(sys.argv[1], f)).convert("L").resize((96, 54))',
    '    px = sorted(im.getdata())',
    '    print(f.split(".")[0], round(sum(px)/len(px), 2), px[int(len(px)*0.99)])',
  ].join('\n');
  const out = spawnSync('python3', ['-c', py, dir], { encoding: 'utf8' });
  if (out.status !== 0) return `  reveal   pixel sampling unavailable: ${(out.stderr || '').trim().split('\n').pop()}`;
  const rows = out.stdout.trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter((r) => r.length === 3);
  if (!rows.length) return '  reveal   no frames captured';
  const first = rows.find((r) => r[2] > 24);
  const step = rows.findIndex((r, i) => i > 0 && Math.abs(r[1] - rows[i - 1][1]) > 3);
  const cadence = rows.length > 1 ? Math.round((rows[rows.length - 1][0] - rows[0][0]) / (rows.length - 1)) : 0;
  const lines = [];
  lines.push(`  reveal   pixels: ${rows.length} sample(s) over ${rows[rows.length - 1][0]}ms (~${cadence}ms/sample screencap resolution)`);
  lines.push(`  reveal   first readable frame at +${first ? first[0] + 'ms' : `never within ${rows[rows.length - 1][0]}ms`}; first visible change at +${step >= 0 ? rows[step][0] + 'ms' : 'n/a'}; max mean ${Math.max(...rows.map((r) => r[1]))}`);
  for (const [t, mean, p99] of rows.filter((r, i) => i % 3 === 0 || r === first)) {
    lines.push(`             +${String(t).padStart(5)}ms  mean ${String(mean).padStart(6)}  p99 ${String(p99).padStart(4)}`);
  }
  return lines.join('\n');
}
function displayedFor(act) {
  const out = adb('shell', 'logcat -d -s ActivityTaskManager:I', '*:S');
  const re = new RegExp(`Displayed [^ ]*\\.${act.split('.').pop()}(?: for user \\d+)?: \\+(?:(\\d+)s)?(\\d+)ms`);
  const hits = out.split('\n').map((l) => re.exec(l)).filter(Boolean);
  return hits.length ? `+${hits[hits.length - 1][1] ? hits[hits.length - 1][1] + 's' : ''}${hits[hits.length - 1][2]}ms` : 'not reported';
}

if (PHASES.includes('settings')) phase('settings (panel entry + short walk)', () => {
  // Settings is a NATIVE screen (SettingsActivity.kt builds LinearLayouts, not a WebView over the hub), so
  // gfxinfo and the frame probe both describe it — unlike Search, which is a hub-rendered page where these
  // numbers would be meaningless. Entry is a one-shot inflate+first-draw cost, not a walking cost, which is
  // why this phase gets its own limits below instead of being judged as a scroll.
  // Climb to the nav bar itself before walking sideways: one UP from deep in the rails lands on a row
  // title, and then RIGHT walks through cards that are not stops — the first version of this phase
  // measured Home for 300 frames because of exactly that.
  for (let i = 0; i < 6; i++) {
    const d = focusedDesc(uiNodes());
    if (/home|movies|series|games|live|search|setting/i.test(d)) break;
    key('KEYCODE_DPAD_UP', 300);
  }
  const stop = walkToStop(/setting/i);
  if (!stop) console.log('  NOTE: no settings entry found in the top bar — this phase measured whatever had focus');
  // Press and sample in one motion: the whole question is what happens in the ~1.3 s after this key reaches the app,
  // so the sampler has to start before the settle sleep, not after it. Total settle stays 2600 ms either way.
  const tPress = Date.now();
  shell('input keyevent KEYCODE_DPAD_CENTER');           // panel inflates and draws here
  if (REVEAL > 0) {
    const dir = `/tmp/scenix-reveal-${Date.now()}`;
    revealSample(REVEAL, tPress, dir);
    console.log(revealReport(dir));
    // The sampling window is not the settle: without this floor the phase read `entered`/`Displayed` while the
    // transition was still in flight and reported the previous activity. Same total wait as the non-reveal path.
    sleep(Math.max(0, 2600 - (Date.now() - tPress)));
    console.log(`  reveal   ActivityTaskManager said Displayed ${displayedFor(topActivity())} for this entry`);
  } else {
    sleep(2600);
  }
  // Say which activity the frames belong to. gfxinfo is per-package, so without this the numbers could be
  // Home's and still look like a panel measurement.
  console.log(`  entered  ${topActivity()}`);
  for (let i = 0; i < Math.min(STEPS, 6); i++) key('KEYCODE_DPAD_DOWN', 420);
  // Leave the panel open when it is the last phase asked for. The end-of-phase dump reads whatever window
  // the package is showing, so a BACK here reported Home's mounted views as if they were Settings'.
  if (PHASES[PHASES.length - 1] !== 'settings') key('KEYCODE_BACK', 900);
});

/* ---------------------------------------------------------------- verdict ---- */
// Settings is entered once and sampled for a handful of frames, so a janky PERCENTAGE over ~17 frames says
// almost nothing (one inflate frame out of 17 already reads as 88% janky — measured). The honest bound is
// the worst-frame ceiling: entry inflates a whole panel in a single frame (AVD: 101 ms p95, 12 slow draw-cmd
// events; the same walk before that rework showed one 67 ms frame, 39 ms of it layout).
const LIMITS = { boot: { jankyPct: 25, p95: 66 }, settings: { jankyPct: 95, p95: 150 }, std: { jankyPct: 10, p95: 33 } };
console.log('\n================ VERDICT ================');
let fail = 0, warn = 0;
for (const r of results) {
  const lim = LIMITS[String(r.phase || '').split(' ')[0]] || LIMITS.std;
  const problems = [];
  if (r.jankyPct > lim.jankyPct) problems.push(`janky ${r.jankyPct}% > ${lim.jankyPct}%`);
  if (r.p95 > lim.p95) problems.push(`p95 ${r.p95}ms > ${lim.p95}ms`);
  if (r.skippedFrameLines > 0) problems.push(`${r.skippedFrameLines} "Skipped frames" log line(s)`);
  if (r.gpuSamples > 0 && r.gpuOver1s > 0) problems.push(`${r.gpuOver1s} GPU frame(s) in a finite >=1s bucket`);
  if (r.gpuOpenBucket > 0) problems.push(`${r.gpuOpenBucket} GPU frame(s) past the last bucket (longer than 25ms, length unmeasurable from gfxinfo)`);
  const soft = [];
  if (r.slowDraw > 5) soft.push(`slow draw cmds ${r.slowDraw}`);
  if (r.missedVsync > 0) soft.push(`missed vsync ${r.missedVsync}`);
  if (r.slowUpload > 0) soft.push(`slow bitmap uploads ${r.slowUpload}`);
  if (r.worstRow && r.worstRow.totalMs > 120) { warn++; problems.push(`a row cost ${r.worstRow.totalMs.toFixed(0)}ms of tile building`); }
  const bad = problems.length > 0;
  if (bad) fail++;
  console.log(`  ${(bad ? 'FAIL' : 'ok  ').padEnd(5)} ${r.phase.padEnd(26)} janky ${r.jankyPct.toFixed(1).padStart(5)}%  p50 ${String(r.p50).padStart(4)}  p90 ${String(r.p90).padStart(5)}  p95 ${String(r.p95).padStart(5)}  vsync ${String(r.missedVsync).padStart(3)}  slowUI ${String(r.slowUi).padStart(4)}  upload ${String(r.slowUpload).padStart(3)}  drawCmd ${String(r.slowDraw).padStart(3)}  gpu>=1s ${r.gpuOver1s}/${r.gpuOpenBucket}open  skippedLog ${r.skippedFrameLines}` +
    `${problems.length ? `   <-- ${problems.join('; ')}` : ''}${soft.length ? `   (${soft.join(', ')})` : ''}`);
}
if (warn) console.log(`  note     ${warn} soft warning(s): a row's tile construction cost more than one viewer-felt hitch budget (120ms)`);

const total = results.reduce((a, r) => ({
  frames: a.frames + r.frames, janky: a.janky + r.janky, jankyPct: 0,
  missedVsync: a.missedVsync + r.missedVsync, slowUi: a.slowUi + r.slowUi,
  slowUpload: a.slowUpload + r.slowUpload, slowDraw: a.slowDraw + r.slowDraw,
  highInput: a.highInput + r.highInput, gpuOver1s: a.gpuOver1s + r.gpuOver1s, gpuOpenBucket: a.gpuOpenBucket + r.gpuOpenBucket,
  skippedFrameLines: a.skippedFrameLines + r.skippedFrameLines,
}), { frames: 0, janky: 0, jankyPct: 0, missedVsync: 0, slowUi: 0, slowUpload: 0, slowDraw: 0, highInput: 0, gpuOver1s: 0, gpuOpenBucket: 0, skippedFrameLines: 0 });
total.jankyPct = total.frames ? Math.round((total.janky / total.frames) * 1000) / 10 : 0;
console.log(`\nTOTAL  frames ${total.frames}  janky ${total.janky} (${total.jankyPct}%)  vsync ${total.missedVsync}  slowUI ${total.slowUi}  uploads ${total.slowUpload}  drawCmd ${total.slowDraw}  inputLatency ${total.highInput}  gpu>=1s ${total.gpuOver1s}/${total.gpuOpenBucket}open  skippedLog ${total.skippedFrameLines}`);

if (COMPARE && existsSync(COMPARE)) {
  try {
    const prev = JSON.parse(fs.readFileSync(COMPARE, 'utf8')).results || [];
    console.log('\n---- delta vs ' + COMPARE + ' ----');
    for (const r of results) {
      const p = prev.find((x) => x.phase === r.phase);
      if (!p) continue;
      const d = (a, b) => `${a} -> ${b} (${b - a >= 0 ? '+' : ''}${Math.round((b - a) * 10) / 10})`;
      console.log(`  ${r.phase.padEnd(26)} janky ${d(p.jankyPct, r.jankyPct).padEnd(26)} p95 ${d(p.p95, r.p95).padEnd(22)} drawCmd ${d(p.slowDraw, r.slowDraw).padEnd(20)} views ${d(p.views || 0, r.views || 0)}`);
    }
  } catch (e) { console.log('compare failed:', e.message); }
}

if (JSON_OUT) {
  writeFileSync(JSON_OUT, JSON.stringify({ dev: DEV, pkg: PKG, hub: HUB, steps: STEPS, abl: ABL, results, total }, null, 2));
  console.log(`\nwrote ${JSON_OUT}${SHOTS ? `   screenshots in ${SHOTS}` : ''}`);
}
console.log(fail ? `\nRESULT: ${fail} phase(s) FAIL, ${warn} warn` : `\nRESULT: PASS (${warn} warn)`);
// This harness runs against a device other agents are using, and the probe switches it arms are read-once
// per process — leaving `debug.scenix.perf 1` armed made a later measurement by someone else look like mine.
if (!process.argv.includes('--keep-props')) {
  for (const pr of ['debug.scenix.perf', 'debug.scenix.perf.every', 'debug.scenix.perf.ms', 'debug.scenix.abl']) shell(`setprop ${pr} ""`);
  console.log('props   debug.scenix.* cleared for the next user of this device (--keep-props to leave them armed)');
}

process.exit(fail ? 1 : 0);
