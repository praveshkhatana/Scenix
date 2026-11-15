#!/usr/bin/env node
/*
 * The probe writes log lines and scripts/tvjank.mjs reads them back with regular expressions. That coupling is
 * invisible to the compiler and broke tonight when a metric was renamed from `gap` to `late`: the harness kept
 * parsing, found nothing, and printed an empty section as if the television were smooth. The fixtures below are
 * lines taken from real logcat output on the AVD and the launch panel, so drift fails here instead of costing a
 * measurement run — which on the panel means ~10 minutes of install per attempt. (A `trace written` fixture lived
 * here too, until the in-app sampling knob was deleted for writing 1 kB files regardless of its settings.)
 */
import { readFileSync } from 'node:fs';

const FIXTURES = [
  // a Choreographer callback that ran late, with spans named inside it and the residue stated
  ['late', 'I ScenixPerf: late 83.3ms inside=browse.bindVH pos=0 19.6ms, card.create moodboard style=poster 15.1ms, browse.createVH type=1 10.3ms covered=52.2ms uncovered=31.2ms',
    (g) => g[1] === '83.3' && g[2].startsWith('browse.bindVH') && g[3] === '52.2' && g[4] === '31.2'],
  // the same shape with a span still open when the window closed
  ['late', 'I ScenixPerf: late 117.0ms inside=settings.rows cat=0 19.1ms covered=19.1ms uncovered=97.6ms open=[settings.paint]',
    (g) => g[5] === 'settings.paint'],
  // one over-budget child inside a tile build, and a step cost
  // occupancy between callbacks — the shape that a huge resynced frame produces and lateness never does
  ['late', 'I ScenixPerf: busy 632.3ms inside=settings.rows cat=0 115.3ms, settings.rows.later cat=0 202.3ms covered=317.6ms uncovered=314.7ms',
    (g) => g[1] === '632.3' && g[2].startsWith('settings.rows') && g[3] === '317.6' && g[4] === '314.7'],
  // Displayed comes in two shapes and the panel-only one used to be all the harness accepted; the emulator's
  // "for user 0" clause made the metric silently report nothing.
  ['display', 'I ActivityTaskManager: Displayed com.scenix.tv.debug/com.scenix.tv.SettingsActivity for user 0: +411ms', (g) => /SettingsActivity$/.test(g[1]) && g[3] === '411'],
  ['display', 'I ActivityTaskManager: Displayed com.scenix.tv/com.scenix.tv.BrowseActivity: +656ms', (g) => /BrowseActivity$/.test(g[1]) && g[3] === '656'],
  // a wait the app names itself, because hub latency hides in no frame stage at all
  ['wait', 'I ScenixPerf: wait settings.data 1223.6ms', (g) => g[1] === 'settings.data' && g[2] === '1223.6'],
  ['span', 'I ScenixPerf: span card.create moodboard style=poster 46.2ms', (g) => g[1].includes('card.create') && g[2] === '46.2'],
  ['step', 'I ScenixPerf: step settings.enter 512.0ms', (g) => g[1] === 'settings.enter'],
  // per-window stage totals, and the platform-appended trace suffix
  ['summary', 'I ScenixPerf: summary SettingsActivity frames=6 over-budget=6 worst=594.5ms [input=0.0ms delay=594.5ms gpu=12.0ms] p50=300ms p95=594ms',
    (g) => g[1].startsWith('SettingsActivity')],
];

// Each fixture is matched by the harness regex of the same name, lifted straight out of tvjank.mjs instead of being
// restated here: a copy of the pattern in this file could stay green while the one that actually runs rotted.
const HARNESS = readFileSync(new URL('./tvjank.mjs', import.meta.url), 'utf8');
const ASSIGN = { late: 'gp', span: 'sp', step: 'st', summary: 'sm', wait: 'wt', display: 'dm' };
const PATTERNS = {};
for (const [name, varName] of Object.entries(ASSIGN)) {
  const grab = new RegExp(`const ${varName} = line\\.match\\((/.*/)[^)]*\\);`).exec(HARNESS);
  PATTERNS[name] = grab ? grab[1] : null;
}

let failed = 0;
for (const [name, line, check] of FIXTURES) {
  const src = PATTERNS[name];
  if (!src) { console.log(`FAIL  tvjank.mjs no longer has a \`line.match(/…/)\` assigned to ${ASSIGN[name]} (${name})`); failed++; continue; }
  let g = null;
  try { g = line.match(new RegExp(src.slice(1, -1))); } catch (e) { console.log(`FAIL  ${name}: pattern does not compile: ${e.message}`); failed++; continue; }
  if (!g) { console.log(`FAIL  the ${name} pattern in tvjank.mjs does not match this real probe line:\n      ${line}`); failed++; continue; }
  let ok = true;
  try { ok = check(g); } catch { ok = false; }
  if (!ok) { console.log(`FAIL  the ${name} pattern matched but captured the wrong fields:\n      ${line}\n      groups: ${JSON.stringify(g.slice(1))}`); failed++; }
}

// And the probe must still emit the tokens those patterns key on — renaming one side is the drift this gate exists for.
const PROBE = readFileSync(new URL('../app/src/main/java/com/scenix/tv/core/PerfProbe.kt', import.meta.url), 'utf8');
// The blockage line's leading word is now a parameter (`late` for a callback behind its vsync, `busy` for
// occupancy between callbacks), so the probe is checked for the interpolation plus both words it can render.
// `wait` is emitted from SettingsActivity through PerfProbe.on(), so it is checked in that file.
for (const token of ['"$kind ', '"span ', '"step ', '"summary ', '"late"', '"busy"']) {
  if (!PROBE.includes(token)) { console.log(`FAIL  PerfProbe.kt no longer emits a line starting with ${token.trim()}`); failed++; }
}

const SETTINGS = readFileSync(new URL('../app/src/main/java/com/scenix/tv/SettingsActivity.kt', import.meta.url), 'utf8');
if (!SETTINGS.includes('"wait settings.data')) { console.log('FAIL  SettingsActivity.kt no longer emits the named hub wait the harness reports'); failed++; }

console.log(failed ? `probe-line contract: ${failed} mismatch(es)` : `probe-line contract: ${FIXTURES.length} fixture lines parse as the harness expects`);
process.exit(failed ? 1 : 0);
