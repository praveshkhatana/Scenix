#!/usr/bin/env node
/*
 * Native Settings has a deliberately dense safety contract: a visual redesign must not turn the
 * phone QR into a focus trap, or hide the only Hub/standalone entry point behind an adult/household
 * gate.  This small source gate is dependency-free so it runs in release QA alongside the Kotlin
 * compile.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(
  new URL('../app/src/main/java/com/scenix/tv/SettingsActivity.kt', import.meta.url),
  'utf8',
);

// The property this used to assert by literal call order -- safe content painted before the household lock --
// is now carried structurally: every locked panel goes through `guarded { … }`, and the unguarded first tab
// paints the safe groups. Call order across a paged layout stopped meaning "safe first", so pinning the
// adjacency was pinning the old layout, not the safety rule (it went red when task-2's control centre moved
// panels into tabs, while the lock itself was untouched).
assert.match(
  source,
  /0 -> paintSafeGroups\(p\)/,
  'the first page of Settings must stay outside the household lock',
);
for (const panel of ['paintNetworkRows', 'paintAdvancedRows', 'addSourcesRows', 'paintHomeLibraryRows']) {
  const offenders = source.split('\n').filter((line, i, all) => {
    if (!new RegExp(`\\b${panel}\\(\\)`).test(line)) return false;
    if (new RegExp(`fun ${panel}\\(`).test(line)) return false;   // the definition, not a call
    if (/guarded\s*\{/.test(line)) return false;                   // wrapped in the lock on this line
    const prev = (all[i - 1] || '') + line;
    return !/guarded\s*\(/.test(prev);
  });
  assert.equal(offenders.length, 0,
    `household-locked panel painted outside the lock: ${offenders.map((l) => l.trim()).join(' | ')}`);
}
assert.match(
  source,
  /contentScroll\.addView\(rows\)/,
  'the scrolling column must contain only the rows container, so a focus trap inside it cannot hold the phone QR',
);
// Two facts about the rail, not one shape: it must be built by `buildPhoneRail()` (so the QR is generated for
// real) and attached to something (so a phone-shaped panel can reach it). An adjacency window between the two
// used to prove that, and it broke the moment app-update wrapped the build in a probe span while deferring the
// attach -- legitimate restructuring of exactly the cost this task is about. Where it is attached is pinned by
// the negative assertion below: never inside the scrolling column.
assert.match(
  source,
  /phoneRail\s*=\s*(?:PerfProbe\.span\([^)]*\)\s*\{\s*)?buildPhoneRail\(\)/,
  'the phone rail must still be produced by buildPhoneRail(), whatever measurement wraps it',
);
assert.match(
  source,
  /\baddView\(\s*phoneRail\b/,
  'the phone rail must be attached, or the pairing QR has no place on screen at all',
);
assert.doesNotMatch(
  source,
  /contentScroll\.addView\(phoneRail/,
  'the phone rail must never live inside the scrolling column',
);
assert.match(
  source,
  /private fun paintSafeGroups\(p: JSONObject\) \{[\s\S]*?paintAppearance\(\)[\s\S]*?paintPlayback\(p\)[\s\S]*?paintPeople\(\)[\s\S]*?paintThisTv\(\)/,
  'the safe half must be appearance, playback, people and this TV, in that order',
);
assert.match(
  source,
  /private fun paintAppearance\(\) \{[\s\S]*?addGroup\("Appearance"\)[\s\S]*?addRow\("Theme"/,
  'Appearance must be a visible group with Theme in it',
);
assert.doesNotMatch(
  source,
  /showPickTheme|requireAdmin \{ pickTheme\(\) \}/,
  'Appearance must not ask for the household PIN',
);
// "One locked row until the PIN is proved" used to be a literal shelf function; the control-centre pass
// spread those panels across tabs behind a single `guarded { … }` helper, which is the same promise in a
// shape a page split cannot break. Pin the helper's decision order rather than its name.
const guardStart = source.indexOf('private fun guarded(build: () -> Unit): Boolean {');
assert.ok(guardStart > 0,
  'household-locked panels must all go through one guarded helper, not per-panel PIN checks');
const guardBody = source.slice(guardStart, guardStart + 3000);
const unlockedCheck = guardBody.indexOf('isSourcesUnlocked()');
const builds = guardBody.indexOf('build()');
assert.ok(unlockedCheck > 0 && builds > unlockedCheck,
  'the guarded helper must settle the household lock before it paints anything the PIN protects');
assert.match(
  source,
  /private fun addRow\([\s\S]*?firstRow == null[\s\S]*?registerControl\("row:\$label", row\)/,
  'each row must be a named remote control and the first row must be the landing stop',
);
assert.match(
  source,
  /private fun controlRow\([\s\S]*?Screens\.rowFill\(app\)[\s\S]*?Focus\.attach\([\s\S]*?scale = false[\s\S]*?control = true/,
  'detail controls must retain shared theme surfaces and an inexpensive, visible focus treatment',
);
assert.match(
  source,
  /contentDescription = listOf\(label, value, note\)[\s\S]*?joinToString\("\. "\)/,
  'a row must announce its label, value and explanation together',
);
assert.match(
  source,
  /addRow\("Hub connection", backendSummary\(\)/,
  'an authorized adult must retain the visible Hub connection affordance',
);
assert.match(
  source,
  /Intent\(this, MainActivity::class\.java\)\.putExtra\("setup", true\)/,
  'Hub connection must retain the existing setup route',
);
assert.match(
  source,
  /if \(app\.prefs\.backendChoice\(\) == Prefs\.BACKEND_STANDALONE\)[\s\S]*?addRow\("Local files"/,
  'Local files must appear only in standalone mode, where the TV really has the files',
);
assert.match(
  source,
  /private fun load\(\)[\s\S]*?api\.prefs\(profileId\)[\s\S]*?api\.profiles[\s\S]*?api\.settings[\s\S]*?private var enteredOnce/s,
  'settings refresh must fan out the independent prefs, profile, and household reads',
);
assert.match(
  source,
  /settingsRefreshVersion[\s\S]*?deferredFocusKey[\s\S]*?deferredScrollY/,
  'a background refresh must retain a versioned focus and viewport snapshot',
);
assert.match(
  source,
  /deferredFocusKey \?: focusedControlKey\(\)[\s\S]*?contentScroll\.scrollTo\(0, keepScrollY\.coerceAtLeast\(0\)\)/,
  'the accepted refresh must restore the prior remote stop and scroll position',
);
assert.match(
  source,
  /private fun requireAdmin\(block: \(\) -> Unit\) \{[\s\S]*?if \(householdRefreshPending\)/,
  'preserved settings controls must stay non-authoritative while household access refreshes',
);
assert.match(
  source,
  /private fun changeLock\(\) \{[\s\S]*?if \(householdRefreshPending\)/,
  'the standalone lock-change path must also wait for a fresh household snapshot',
);

console.log('TV SETTINGS CONTROL-CENTRE STATIC CHECK OK');
