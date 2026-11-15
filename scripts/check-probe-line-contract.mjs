#!/usr/bin/env node
/*
 * The probe writes log lines and scripts/tvjank.mjs reads them back with regular expressions. That coupling is
 * invisible to the compiler and broke tonight when a metric was renamed from `gap` to `late`: the harness kept
 * parsing, found nothing, and printed an empty section as if the television were smooth. The fixtures below are
 * lines taken from real logcat output on the AVD and the launch panel, so drift fails here instead of costing a
 * measurement run — which on the panel means ~10 minutes of install per attempt.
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
  ['span', 'I ScenixPerf: span card.create moodboard style=poster 46.2ms', (g) => g[1].includes('card.create') && g[2] === '46.2'],
  ['step', 'I ScenixPerf: step settings.enter 512.0ms', (g) => g[1] === 'settings.enter'],
  // per-window stage totals, and the platform-appended trace suffix
  ['summary', 'I ScenixPerf: summary SettingsActivity frames=6 over-budget=6 worst=594.5ms [input=0.0ms delay=594.5ms gpu=12.0ms] p50=300ms p95=594ms',
    (g) => g[1].startsWith('SettingsActivity')],
  ['trace', 'I ScenixPerf: trace written /storage/emulated/0/Android/data/com.scenix.tv.debug/files/trace/scenix-1794758057106.dm.trace',
    (g) => g[1].endsWith('.dm.trace')],
];

// Each fixture is matched by the harness regex of the same name, lifted straight out of tvjank.mjs instead of being
// restated here: a copy of the pattern in this file could stay green while the one that actually runs rotted.
const HARNESS = readFileSync(new URL('./tvjank.mjs', import.meta.url), 'utf8');
const ASSIGN = { late: 'gp', span: 'sp', step: 'st', summary: 'sm', trace: 'tr' };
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
for (const token of ['"late ', '"span ', '"step ', '"summary ', '"trace written ']) {
  if (!PROBE.includes(token)) { console.log(`FAIL  PerfProbe.kt no longer emits a line starting with ${token.trim()}`); failed++; }
}

console.log(failed ? `probe-line contract: ${failed} mismatch(es)` : `probe-line contract: ${FIXTURES.length} fixture lines parse as the harness expects`);
process.exit(failed ? 1 : 0);
