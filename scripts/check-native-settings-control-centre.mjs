#!/usr/bin/env node
/*
 * The television's Settings page is a control centre for the household, not a workshop and not a set
 * of tabs a viewer has to memorise. This check pins the three rules the rework was asked to hold:
 *
 *   1. No design-system or tooling surface is reachable from user Settings. The component catalogue
 *      stays an activity the capture gates launch over adb (it remains declared in the debug and qa
 *      manifests); a person holding a D-pad is never asked to choose between "Theme" and a studio.
 *   2. Every setting sits behind one search entry. It lists settings across all panels — including the
 *      ones inside the locked household shelf — names the panel and group each lives in, jumps there,
 *      and narrows when the paired phone types. A search result that lands on nothing says why.
 *   3. The Hub row repeats what the Hub reported instead of inventing a sentence from `behind == 0`,
 *      and promises a restart only when the Hub is the thing that restarts.
 *
 * Pure text assertions against the shipped source: no device, no network, no Gradle. It fails loudly
 * and says which rule broke, because every one of them was broken once already.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

const settings = read('app', 'src', 'main', 'java', 'com', 'scenix', 'tv', 'SettingsActivity.kt');

/** Source of one function, so an assertion cannot be satisfied by an unrelated line elsewhere. */
const body = (signature) => {
  const start = settings.indexOf(signature);
  assert.ok(start >= 0, `missing ${signature}`);
  const nextMember = settings.indexOf('\n    private fun ', start + signature.length);
  const end = settings.indexOf('\n    companion object', start);
  const stop = [nextMember, end].filter((i) => i > start).sort((a, b) => a - b)[0] ?? settings.length;
  return settings.slice(start, stop);
};

// ---- 1. no design-system surface in the user's Settings -----------------------------------------
// A comment may name the studio to explain why it is gone; what must not exist is an Intent that opens
// it from this page.
assert.doesNotMatch(
  settings,
  /Intent\(this, StudioActivity/,
  'the design-system catalogue is reachable from user Settings again; open it over adb instead',
);
assert.match(
  settings,
  /check-studio-capture-safety\.mjs/,
  'the removal of the studio row should say out loud how the capture gates still reach the activity',
);
for (const variant of ['debug', 'qa']) {
  assert.match(
    read('app', 'src', variant, 'AndroidManifest.xml'),
    /android:name="\.StudioActivity"/,
    `${variant} build must still declare StudioActivity so the capture gates can open it`,
  );
}

// ---- 2. one search entry, every setting behind it ------------------------------------------------
assert.match(body('private fun paint()'), /paintSearchEntry\(\)/, 'Settings no longer opens with a route into every panel');
assert.match(settings, /private fun paintSearchEntry\(\)/, 'the search entry was removed from the shell');
assert.match(settings, /private val settingCatalogue = listOf\(/, 'settings outside the current panel are no longer searchable');
assert.match(
  body('private fun addRow('),
  /paintingPlaces\[label\] = SettingPlace\(label, category, currentGroup\)/,
  'rows stopped registering themselves, so the index would drift from what the page actually shows',
);
assert.match(
  body('private fun paint()'),
  /renderedPlaces\.putAll\(paintingPlaces\)\n\s*visitedCategories\.add\(category\)/,
  'the per-panel index stopped being committed, so search would offer settings that are not on the page',
);
assert.match(
  body('private fun addGroup('),
  /groupOrder\.getOrPut\(category\)/,
  'groups stopped recording their order, so the sheet can no longer mirror the page',
);
const jump = body('private fun jumpToSetting(');
assert.match(jump, /deferredFocusKey = key/, 'a jump no longer hands the ring to the setting that was named');
assert.match(jump, /category = place\.category/, 'a jump stopped moving to the panel that owns the setting');
assert.match(jump, /status\.text = if \(controlsByKey\.containsKey\(key\)\)/, 'a jump can now land on nothing without saying why');
assert.match(
  body('private fun openSettingSearch()'),
  /needs the household PIN/,
  'a locked panel hides its settings from search instead of naming the way in',
);
assert.match(
  body('override fun onRemoteText(text: String): Boolean'),
  /if \(searchIsOpen\)/,
  'the paired phone can no longer type a setting name into the sheet',
);

// ---- 3. the Hub row repeats the Hub ------------------------------------------------------------
const hubBody = body('private fun hubBuildReport(');
assert.doesNotMatch(
  body('private fun paintNetworkRows()'),
  /state\.behind == 0 ->/,
  'a zero was read as "up to date" again; only the Hub knows whether it is current',
);
assert.match(hubBody, /HubUpdate\.rowText\(state\)/, 'the Hub row invents wording instead of repeating the Hub');
assert.match(hubBody, /if \(!state\.canUpdate\) return/, 'an update is attempted on a Hub that said it cannot update');
assert.match(
  hubBody,
  /if \(restarts\) "The Hub updated and will restart shortly"/,
  'a restart is promised unconditionally, including under a supervisor that owns the process',
);
assert.match(hubBody, /dataLoss/, 'an update that spends cached data stopped saying so');

// ---- 4. what the first frame is allowed to build -----------------------------------------------
// Priced on the launch panel (Sony BRAVIA VU1, steps 4): building the whole first panel before the
// first frame was 270 ms of named main-thread work (`settings.rows cat=0`), Displayed +429ms, and a
// `Skipped 36 frames!` line behind it. The deferral below the fold is the measured fix, so it must not
// be quietly re-inlined by whoever next edits this page.
assert.match(
  settings,
  /rowBuildBudget = if \(firstPaintDone\) -1 else FIRST_FRAME_ROWS/,
  'the first reveal stopped deferring below-the-fold plates, so Settings pays for them again',
);
assert.match(
  settings,
  /private const val FIRST_FRAME_ROWS = \d+/,
  'the first-frame budget has no named size, so nobody can price a change to it',
);
// Priced on the same panel: splitting the rows halved the worst entry frame (948-964 ms to 318-648 ms)
// and left `Displayed` unmoved (+346/+429 before, +387/+361 after), because the page was INVISIBLE until
// three hub answers landed. Chrome that is already built is shown immediately; only the rows wait.
assert.match(
  settings,
  /if \(!refreshing && !PerfProbe\.ablate\("oldReveal"\)\) page\.visibility = View\.VISIBLE/,
  'Settings hides chrome it has already built until the hub answers — the black screen on a slow hub',
);
assert.match(
  settings,
  /"wait settings\.data /,
  'the wait for household data is unnamed, so the reveal policy cannot be priced against the build spans',
);
assert.match(
  settings,
  /val refreshing = snapshotSeen/,
  'first entry stopped being distinguished from a refresh, so "Reading your preferences…" reappears as "Refreshing settings…"',
);
assert.match(
  body('private fun paint()'),
  /settings\.rows\.later cat=/,
  'the deferred plates are no longer priced by name, so the split cannot be re-measured',
);
assert.match(
  body('private fun paint()'),
  /if \(generation != paintGeneration\) return@post/,
  'a repaint during the deferral could append stale plates to a rebuilt panel',
);
assert.match(
  body('private fun paint()'),
  /\(controlsByKey\[keepKey\] \?: firstRow\)\?\.requestFocus\(\)/,
  'focus is resolved before the deferred plates exist, so a jump to one of them misses',
);

console.log(
  `native settings control-centre check OK — no design-system route in user Settings, ` +
    `${(settings.match(/SettingPlace\("/g) ?? []).length} settings indexed behind one search entry, ` +
    `Hub wording taken from the contract`,
);
