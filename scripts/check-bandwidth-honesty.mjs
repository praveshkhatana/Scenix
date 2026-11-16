#!/usr/bin/env node
/**
 * scripts/check-bandwidth-honesty.mjs — a rate nobody measured is never printed as a measurement.
 *
 * The problem this pins, measured on emulator-5554 in standalone mode, one Play press:
 *
 *     bandwidth estimate 2400 kbps (0B in 0ms)
 *     no byte from this copy in 11511ms (it asked for 5.83 Mbps) — asking for another
 *
 * The very next decision after that line was taken from it, and it was not a measurement. media3's
 * `DefaultBandwidthMeter.onNetworkTypeChanged()` recomputes a country and network-type table default
 * and reports it through the SAME `bandwidthSample` event a real sample uses, with zero bytes over
 * zero elapsed time. Our analytics listener at the time logged the event verbatim, so a constant
 * arrived in the log wearing the exact shape of an observation — and the log is what the next decision
 * is read off, and what the report was read off.
 *
 * At HEAD the same event carries this app's own `LOCAL_LADDER_INITIAL_BITRATE_BPS` (9 Mbps) instead of
 * the table's 2400, because `setInitialBitrateEstimate` replaces the whole network-type map. That is
 * the same defect wearing our constant: `9000 kbps (0B in 0ms)` is still an assumption printed as a
 * measurement. So this gate does NOT search for the literal 2400, which would go green the moment the
 * constant changed. It pins the invariant instead:
 *
 *   1. the log line for an estimate goes through `BandwidthHonesty`, which names the reading
 *      `measured` or `assumed`, so the two can never be confused;
 *   2. a reading with no bytes, or no elapsed time, is classified `assumed` — the rule lives in the
 *      Kotlin object and its JUnit test, and this gate checks the object still states it;
 *   3. the local-ladder seed is still allowed to exist and still allowed to start a ladder (having a
 *      sane starting rung is good), it just may not be called measured. A fix that deleted the seed to
 *      satisfy this gate would be trading one problem for another, so the seed is required present.
 *
 * No port, no device, no network: this reads source. It is a quick-tier gate.
 */
'use strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLAYER = path.join(ROOT, 'app/src/main/java/com/scenix/tv/PlayerActivity.kt');
const POLICY = path.join(ROOT, 'app/src/main/java/com/scenix/tv/core/BandwidthHonesty.kt');
const SEED = path.join(ROOT, 'app/src/main/java/com/scenix/tv/core/PlaybackOriginPolicy.kt');
const TEST = path.join(ROOT, 'app/src/test/java/com/scenix/tv/core/BandwidthHonestyTest.kt');

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, pass: true });
    console.log('  ok  ' + name);
  } catch (e) {
    results.push({ name, pass: false, detail: e.message });
    console.log('  FAIL  ' + name + ': ' + e.message);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function read(p) {
  assert(fs.existsSync(p), 'missing file: ' + path.relative(ROOT, p));
  return fs.readFileSync(p, 'utf8');
}

// ---------------------------------------------------------------------------------------------
// 1. The rule exists, and states the two halves of the evidence.

check('the honesty rule exists and needs bytes AND time', () => {
  const src = read(POLICY);
  assert(/object\s+BandwidthHonesty/.test(src), 'BandwidthHonesty object is gone');
  // The classification must consult both halves; one alone is not a rate.
  assert(/totalBytesLoaded\s*>\s*0L/.test(src), 'the rule no longer requires a byte count');
  assert(/totalLoadTimeMs\s*>\s*0/.test(src), 'the rule no longer requires elapsed time');
  assert(/bitrateBps\s*>\s*0L/.test(src), 'the rule no longer requires a nonzero estimate');
  for (const word of ['MEASURED', 'ASSUMED']) {
    assert(new RegExp('const\\s+val\\s+' + word).test(src), `the ${word} label is gone`);
  }
});

// 2. The log site goes through it, and does not print a bare rate.

check('the estimate log line is labelled, not printed raw', () => {
  const src = read(PLAYER);
  assert(
    /BandwidthHonesty\.of\(\s*bitrateEstimate\s*,\s*totalBytesLoaded\s*,\s*totalLoadTimeMs\s*\)/.test(src),
    'onBandwidthEstimate no longer routes the reading through BandwidthHonesty.of(...)',
  );
  assert(
    /\.describe\(\)/.test(src),
    'the estimate log line no longer uses the labelled description',
  );
  // The exact shape of the bug: a raw interpolated rate followed by a raw byte/time pair.
  const raw = /"bandwidth estimate \$\{[^}]*\/ 1000\} kbps"\s*\+\s*" \(\$\{totalBytesLoaded\}B in \$\{totalLoadTimeMs\}ms\)"/;
  assert(!raw.test(src), 'the unlabelled (0B in 0ms)-shaped log line is back');
});

check('the standing meter estimate is labelled too', () => {
  const src = read(PLAYER);
  // The rung-release line printed a bare rate from the meter, with no sample taken there.
  const bare = /"start rung released to adaptive selection, bandwidth "\s*\n?\s*\+\s*\(\(bandwidthMeter/;
  assert(!bare.test(src), 'the rung-release line prints a bare unlabelled rate again');
  assert(
    /start rung released to adaptive selection, bandwidth \$\{held\.kbps\} kbps \(\$\{held\.kind\}\)/.test(src),
    'the rung-release line no longer names whether its rate was measured',
  );
});

// 3. The seed stays. This gate must not be satisfiable by deleting the optimisation.

check('the local-ladder seed survives and is still used', () => {
  const policy = read(SEED);
  assert(
    /LOCAL_LADDER_INITIAL_BITRATE_BPS\s*=\s*[\d_]+L/.test(policy),
    'the local-ladder initial bitrate constant is gone — having a sane starting rung is not the defect',
  );
  const src = read(PLAYER);
  assert(
    /setInitialBitrateEstimate\(PlaybackOriginPolicy\.LOCAL_LADDER_INITIAL_BITRATE_BPS\)/.test(src),
    'the local-ladder seed is no longer applied to the meter',
  );
});

// 4. The label cannot be quietly dropped by a later edit: a test states the rule and the case that shipped.

check('a test pins the case that actually shipped', () => {
  const src = read(TEST);
  assert(/class\s+BandwidthHonestyTest/.test(src), 'BandwidthHonestyTest is gone');
  assert(
    /BandwidthHonesty\.of\([^)]*2_400_000L[^)]*totalBytesLoaded\s*=\s*0L[^)]*totalLoadTimeMs\s*=\s*0/.test(src),
    'the 0B-in-0ms case from the report is no longer asserted',
  );
  assert(/evidence\(/.test(src), 'no test states that an unmeasured estimate is not evidence about the link');
});

// ---------------------------------------------------------------------------------------------

const failed = results.filter((r) => !r.pass);
console.log('\n' + (failed.length
  ? `${failed.length}/${results.length} checks FAILED`
  : `bandwidth honesty: ${results.length}/${results.length} checks OK`));
if (failed.length) {
  for (const f of failed) console.log('FAILED: ' + f.name + ' — ' + f.detail);
  process.exit(1);
}
