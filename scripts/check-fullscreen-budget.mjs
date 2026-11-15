#!/usr/bin/env node
/*
 * scripts/check-fullscreen-budget.mjs — enforce the full-screen layer rule at pack-validation time.
 *
 * The owner-approved contract (task-7): a theme may mount AT MOST ONE full-screen bitmap layer plus ONE gradient
 * veil over it, both static during scroll, and the pair together must cost <= 6 ms GPU p50 at 1080p60 on a 2 GB
 * Android 11 panel. Two of those three clauses are decidable from the pack text alone, which is what this script is
 * for: a theme author should be told at pack-validation time that their pack mounts three full-screen images, not
 * shown a jank graph after someone walks it on hardware. The third clause (the 6 ms) can only be priced on a panel,
 * so `--measure <json>` accepts that figure when someone has one and fails it here rather than in a review thread.
 *
 * Emulators cannot settle the 6 ms number — host GPUs make every ablation look fine — so nothing in the default run
 * path depends on a device. See scripts/tvsweep.mjs for how the panel figure is produced.
 *
 *   node scripts/check-fullscreen-budget.mjs                       # every pack referenced by themes.json
 *   node scripts/check-fullscreen-budget.mjs --pack path/to.json    # one pack
 *   node scripts/check-fullscreen-budget.mjs --measure gpu.json     # also assert the measured GPU p50 clause
 */
'use strict';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

const MAX_BITMAPS = 1;      // "at most one full-screen bitmap layer"
const MAX_VEILS = 1;        // "+ one static gradient veil"
const GPU_P50_MS = 6;       // "together <= 6 ms GPU p50 at 1080p60 on a 2 GB Android 11 panel"

const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf('--' + n); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined; };

// A layer is full-screen when it covers the canvas; the pack vocabulary today puts those under `hero`/`preview`
// (billboard art) and `panel`. A pack may also declare them explicitly, which is what new packs should do because
// inference can only ever be as good as naming.
function layers(pack) {
  const out = [];
  for (const l of Array.isArray(pack.layers) ? pack.layers : []) {
    out.push({ name: l.id || l.name || '(unnamed)', kind: l.kind || 'bitmap', fullscreen: l.fullscreen !== false, animatedWhileScrolling: !!l.animated });
  }
  if (!out.length) {
    // Fallback for packs written before the rule existed: count the image slots that are mounted across the whole
    // canvas. Deliberately conservative — a wrong "too many" sends a human to look, a wrong "fine" hides jank.
    const imgKeys = /(billboard|backdrop|wallpaper|heroImage|stage|veil|scrim|gradient)/i;
    const walk = (o, where) => {
      for (const [k, v] of Object.entries(o || {})) {
        const key = `${where}${k}`;
        if (typeof v === 'string' && imgKeys.test(k) && !/none|false/i.test(v)) {
          out.push({ name: key, kind: /veil|scrim|gradient/i.test(k) ? 'veil' : 'bitmap', fullscreen: true, animatedWhileScrolling: false });
        } else if (v && typeof v === 'object') walk(v, `${key}.`);
      }
    };
    for (const sect of ['hero', 'preview', 'panel', 'player']) walk(pack[sect], `${sect}.`);
  }
  return out;
}

function checkPack(file, pack, notes) {
  const errs = [];
  const ls = layers(pack);
  const bitmaps = ls.filter((l) => l.fullscreen && l.kind !== 'veil');
  const veils = ls.filter((l) => l.fullscreen && l.kind === 'veil');
  if (bitmaps.length > MAX_BITMAPS) errs.push(`${bitmaps.length} full-screen bitmap layers (${bitmaps.map((b) => b.name).join(', ')}), contract allows ${MAX_BITMAPS}`);
  if (veils.length > MAX_VEILS) errs.push(`${veils.length} full-screen veil layers (${veils.map((v) => v.name).join(', ')}), contract allows ${MAX_VEILS}`);
  const moving = ls.filter((l) => l.animatedWhileScrolling);
  if (moving.length) errs.push(`layer(s) animated while scrolling: ${moving.map((m) => m.name).join(', ')} — both layers must be static during scroll`);
  const declared = Array.isArray(pack.layers) && pack.layers.length > 0;
  console.log(`  ${path.basename(file)}  id=${pack.id || '?'}  full-screen bitmaps=${bitmaps.length} veils=${veils.length}${moving.length ? ' animated=' + moving.length : ''}${declared ? '' : '  UNDECLARED'}`);
  if (!declared) notes.push(`${file}: no \`layers\` block — the count comes from guessing at hero/preview/panel keys, so this pack cannot actually be judged by text yet`);
  return errs;
}

let failed = 0;
const notes = [];
// Packs are referenced by name in design-system/themes.json and shipped as assets; resolve them the way the app
// does instead of assuming one directory, because a checker that silently resolves nothing reports a clean bill of
// health for a set it never read.
const SEARCH = ['app/src/main/assets', 'hub/web/assets', 'design-system'];
const registry = JSON.parse(readFileSync('design-system/themes.json', 'utf8'));
const missing = [];
const resolved = registry.themes.map((th) => {
  const hit = SEARCH.map((d) => path.join(d, th.asset || 'theme.json')).find((f) => existsSync(f));
  if (!hit) missing.push(`${th.id} (${th.asset})`);
  return { file: hit, theme: th };
}).filter((r) => r.file);
if (missing.length) console.log(`  NOTE  no pack asset found for: ${missing.join(', ')}`);
const targets = flag('pack') ? [flag('pack')] : resolved.map((r) => r.file);

console.log(`fullscreen-layer budget (rule: <=${MAX_BITMAPS} bitmap + <=${MAX_VEILS} static veil, together <=${GPU_P50_MS}ms GPU p50 at 1080p60 / 2GB Android 11 panel)`);
for (const f of targets) {
  const buf = readFileSync(f);
  const th = resolved.find((r) => r.file === f);
  const errs = checkPack(f, JSON.parse(buf.toString('utf8')), notes);
  // The registry pins each pack by hash; a pack that drifted from its registered hash has not been reviewed at all.
  if (th && th.theme.sha256 && createHash('sha256').update(buf).digest('hex') !== th.theme.sha256) {
    errs.push(`pack no longer matches design-system/themes.json sha256 for ${th.theme.id}`);
  }
  if (errs.length) { failed++; for (const e of errs) console.log(`    FAIL ${e}`); }
}

// The measured clause is only checked when a figure exists; there is no honest default for it.
const mf = flag('measure');
if (mf) {
  const m = JSON.parse(readFileSync(mf, 'utf8'));
  const p50 = typeof m.gpuP50Ms === 'number' ? m.gpuP50Ms : (m.gpu && typeof m.gpu.p50 === 'number' ? m.gpu.p50 : undefined);
  if (p50 === undefined) { console.log(`  measure   FAIL ${mf} carries no gpuP50Ms / gpu.p50 field`); failed++; }
  else if (p50 > GPU_P50_MS) { console.log(`  measure   FAIL gpu p50 ${p50}ms > ${GPU_P50_MS}ms contract — panel figure required, emulator cannot settle this`); failed++; }
  else console.log(`  measure   gpu p50 ${p50}ms within the ${GPU_P50_MS}ms clause`);
} else {
  console.log(`  measure   skipped (no --measure <json>): the <=${GPU_P50_MS}ms GPU clause needs a panel capture`);
}

if (notes.length) {
  console.log(`  undeclared: ${notes.length}/${targets.length} pack(s) mount their layers through app-side code, not a \`layers\` block, so the text rule above could not decide them.`);
  // A trailing switch has no value, so flag() would return undefined here; check for its presence instead.
  if (argv.includes('--require-declared')) {
    console.log('  FAIL --require-declared: every pack must state its full-screen layers before the budget can gate it');
    failed++;
  }
}
const verdict = failed ? `fullscreen-layer budget: ${failed} pack(s) outside the contract`
  : notes.length ? `fullscreen-layer budget: nothing outside the contract, but only ${targets.length - notes.length}/${targets.length} pack(s) could actually be decided by text`
  : `fullscreen-layer budget: ${targets.length} pack(s) inside the contract`;
console.log(verdict);
process.exit(failed ? 1 : 0);
