#!/usr/bin/env node
/*
 * The glow theme hands D-pad focus to haloRow's outer canvas.  Custom profile rows must forward
 * their action to that canvas; otherwise a row can look focused while OK silently does nothing.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(
  new URL('../app/src/main/java/com/scenix/tv/ManageProfilesActivity.kt', import.meta.url),
  'utf8',
);

// The glow wrapper is handed the action as a trailing `onClick` lambda; the old trailing-lambda
// call shape is a real regression here, not a style change: the wrapper takes isFocusable and
// isClickable away from the row, so an action left on the row alone is never reachable.
assert.match(
  source,
  /if \(app\.theme\.focusStyle == "glow"\)[\s\S]*?Screens\.haloRow\(this, app, row, Screens\.listRadius\(app\), onClick = \{ showProfileActions\(p\) \}\)/,
  'the glow-profile focus canvas must preserve the profile editor action',
);
// The ring packs keep the flat path: the row itself stays clickable, so it must carry the action too.
assert.match(
  source,
  /Focus\.attach\(row, row, app, Screens\.listRadius\(app\), scale = false, elevate = false\)/,
  'the ring focus path must keep the row itself as the focus target',
);

console.log('PROFILE EDITOR FOCUS GATE OK');
