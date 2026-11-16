#!/usr/bin/env node
/*
 * scripts/check-row-plate-reuse.mjs — a focus change must not re-buy the plate it is painting.
 *
 * Task-24 found that the shared builders in core/Screens.kt allocated their focused/unfocused plates
 * inside the `onFocus` callback, so walking a settings list with a remote paid a GradientDrawable plus a
 * round of theme-token reads on every key press, and a picker rebuilt per typed chunk paid it again per
 * option. The cost showed up as main-thread work between frames that no frame metric could name.
 *
 * The rule this gate holds: inside any onFocus callback in Screens.kt, a plate allocation is allowed only
 * behind a memo (`x == null`) or behind a debug-only ablation guard (`PerfProbe.ablate("platememo")`), i.e.
 * at most once per built view on a shipping build. Build-time hoisting is also fine, which is why the check
 * looks inside callbacks rather than counting allocations in the file. The rig branch is removed from the
 * text before testing, so the check reads what a real viewer pays, not what a measurement arm pays.
 *
 *   node scripts/check-row-plate-reuse.mjs            # exit 0 when every callback is memoized
 */
import { readFileSync } from 'node:fs';
const SRC = process.argv[2] || 'app/src/main/java/com/scenix/tv/core/Screens.kt';
const src = readFileSync(SRC, 'utf8');

// Extract each `onFocus = { ... }` closure body by brace matching, so a nested lambda cannot fool us.
function closures(text) {
  const out = [];
  // Seed i with the first real match: an unseeded loop treats index 0 as a match and slices the whole file.
  const NEEDLE = 'onFocus = {';
  for (let i = text.indexOf(NEEDLE); i >= 0; i = text.indexOf(NEEDLE, i + 1)) {
    let depth = 0;
    for (let j = text.indexOf('{', i); j < text.length; j++) {
      if (text[j] === '{') depth++;
      else if (text[j] === '}') { depth--; if (depth === 0) { out.push(text.slice(i, j + 1)); i = j; break; } }
    }
  }
  return out;
}
const ALLOC = /(Views\.rounded\(|rowFill\(|rowFillFocused\()/;
// Cut every `PerfProbe.ablate("…")` branch (brace-matched) before testing: that branch is the measurement
// rig which deliberately re-pays the cost, and it cannot run on a build whose props are empty.
function withoutRig(text) {
  let out = text, guard;
  while ((guard = out.match(/if\s*\(\s*PerfProbe\.ablate\(/))) {
    let depth = 0, start = guard.index;
    for (let j = out.indexOf('{', start); j < out.length; j++) {
      if (out[j] === '{') depth++;
      else if (out[j] === '}') { depth--; if (depth === 0) { out = out.slice(0, start) + out.slice(j + 1); break; } }
    }
  }
  return out;
}
const bodies = closures(src);
let bad = 0, rigs = 0;
for (const raw of bodies) {
  const b = withoutRig(raw);
  if (b !== raw) rigs++;
  if (!ALLOC.test(b)) continue;
  // Two honest memo shapes: test the plate for null, or test a resolved flag. The second exists because a
  // focused plate can be legitimately absent (classic packs have none), and re-asking the theme every
  // press to find that out is the same repeated work this gate is about.
  if (/==\s*null|\bresolved\b|Resolved\b/.test(b)) continue;   // memoized: at most one probe per built view
  bad++;
  console.log(`FAIL onFocus callback allocates a plate on every focus change: ${b.split('\n')[0].trim()}`);
  console.log(`     ${b.replace(/\s+/g, ' ').slice(0, 160)}`);
}
if (!bodies.length) { console.log('FAIL no onFocus callbacks found in ' + SRC + ' — the check lost its target'); process.exit(1); }
console.log(`row-plate reuse: ${bodies.length} focus callback(s) scanned (${rigs} carrying a measurement-rig branch), ${bad} allocating per press on a shipping build`);
process.exit(bad ? 1 : 0);
