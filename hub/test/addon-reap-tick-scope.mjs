// Characterization for the addon failure-ledger reaper (hub/core/addons.js reapUpstreamFailures).
// The tick summary is emitted from a finally block, so its tallies (cleared/failedNow/skipped) must be
// declared OUTSIDE try. When they lived inside try, every scheduled tick threw
// "ReferenceError: cleared is not defined" at the summary line instead of reporting - observed 602 times
// in one hub.log while the reaper's actual clear/cooldown work kept running. This pins the invariant:
// with an empty ledger (no asks, no network) the reaper resolves without throwing.
process.env.ADDON_REAP_INTERVAL_MS = String(10 * 60 * 1000); // longest allowed interval; stray ticks stay quiet during the test

const ns = await import('../core/addons.js');
const addons = ns.default ?? ns; // CommonJS module.exports lands on .default under ESM interop

function fail(msg) { console.error('ADDON REAP SCOPE REPRO FAIL - ' + msg); process.exit(1); }

try {
  addons.util.clearAllUpstreamFailures();   // start from an empty ledger so the loop body makes no asks
  await addons.reapUpstreamFailures();      // pre-fix: rejects ReferenceError here (finally reads try-scoped vars)
} catch (err) {
  fail('reapUpstreamFailures threw: ' + (err && err.message));
}

console.log('{"threw":false,"emptyLedger":true}');
console.log('ADDON REAP SCOPE REPRO OK');
process.exit(0);