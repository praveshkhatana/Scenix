/*
 * packages/core/__fixtures__/progress-golden/fixtures.mjs
 *
 * Case data for the progress-store golden equivalence harness. Each case is a world: one or more
 * sessions against one profile store. A session optionally seeds the persisted progress.json text
 * before the store is constructed (null = absent file, an object = written as JSON, a string = raw
 * text written verbatim, '$prev' = whatever the previous session persisted), then runs a list of
 * ops. Ops may carry advanceMs, which steps the shared steppable clock before the call - the
 * breadcrumb throttle and the 30-day top-watched window need time to pass inside one case.
 *
 * Both harness sides consume these fixtures: gen-golden.mjs drives the REAL p81 hub/core/store.js
 * (CommonJS) through them; run.mjs drives the v2 packages/core/progress.js through the same ops
 * and deep-compares. Neither side may import the other implementation.
 *
 * Zero-CJK policy: this file (and every file in this harness) contains no characters outside the
 * codepoint ranges allowed by the repo language policy - English/Hinglish-Latin only.
 */

export const FIXED_NOW = 1700000000000;

// Fixture-local arithmetic only (timestamps and boundaries); the module under test owns no clock.
const DAY = 24 * 60 * 60 * 1000;
const WINDOW = 30 * DAY;

export const CASES = [
  // 1. The first save for a profile that has never been seen: zero-default reads before, a full
  //    record after, and the record reachable through the rails.
  {
    name: 'first-save',
    world: { sessions: [ { initial: null, ops: [
      { m: 'setProgress', a: ['p-a', 't01', { positionMs: 60000, durationMs: 3600000, clientTag: 'tv' }] },
      { m: 'progressFor', a: ['p-a', 't01'] },
      { m: 'continueIdentities', a: ['p-a'] },
    ] } ] },
  },

  // 2. Overwrite save: a later patch replaces the record field by field. A heartbeat that says
  //    nothing about quality keeps the stored choice; an explicit 'auto' clears it to null.
  {
    name: 'overwrite-save',
    world: { sessions: [ { initial: { 'p-a': { t01: {
      positionMs: 300000, watchedMs: 300000, durationMs: 3600000, quality: '1080p',
      episode: null, updatedAt: FIXED_NOW - 3600000, lastWatchedAt: FIXED_NOW - 3600000,
    } } }, ops: [
      { m: 'setProgress', a: ['p-a', 't01', { positionMs: 900000, durationMs: 3600000, clientTag: 'web' }] },
      { m: 'progressFor', a: ['p-a', 't01'] },
      { m: 'setProgress', a: ['p-a', 't01', { quality: 'auto', clientTag: 'web' }] },
      { m: 'qualityFor', a: ['p-a', 't01'] },
      { m: 'progressFor', a: ['p-a', 't01'] },
    ] } ] },
  },

  // 3. Backward jump: the patch value wins even when it is far behind the stored position; only
  //    the PROGRESS JUMP log names the move (|delta| >= 60s). No refusal, no clamping.
  {
    name: 'backward-jump',
    world: { sessions: [ { initial: { 'p-a': { t01: {
      positionMs: 300000, watchedMs: 300000, durationMs: 3600000,
      updatedAt: FIXED_NOW - 60000, lastWatchedAt: FIXED_NOW - 60000,
    } } }, ops: [
      { m: 'setProgress', a: ['p-a', 't01', { positionMs: 60000, clientTag: 'tv' }] },
      { m: 'progressFor', a: ['p-a', 't01'] },
    ] } ] },
  },

  // 4. Per-profile isolation - the ledger defect this port exists to fix: one profile's writes must
  //    never appear on another profile's rails. Plus the empty-key guards (falsy profile/identity).
  {
    name: 'per-profile-isolation',
    world: { sessions: [ { initial: null, ops: [
      { m: 'setProgress', a: ['p-a', 't01', { positionMs: 120000, durationMs: 3600000, clientTag: 'tv' }] },
      { m: 'setProgress', a: ['p-b', 't01', { positionMs: 240000, durationMs: 3600000, clientTag: 'web' }] },
      { m: 'progressFor', a: ['p-a', 't01'] },
      { m: 'progressFor', a: ['p-b', 't01'] },
      { m: 'continueIdentities', a: ['p-a'] },
      { m: 'continueIdentities', a: ['p-b'] },
      { m: 'topWatchedIdentities', a: ['p-a', FIXED_NOW] },
      { m: 'topWatchedIdentities', a: ['p-c', FIXED_NOW] },
      { m: 'setProgress', a: ['', 't01', { positionMs: 1 }] },
      { m: 'setProgress', a: ['p-a', '', { positionMs: 1 }] },
    ] } ] },
  },

  // 5. Hold/release across sessions: a dismissal persists into the next session (the file carries
  //    dismissedAt), a real advance re-arms the tile ("re-arm happens by watching"), and a final
  //    heartbeat at the same playhead preserves the dismissal.
  {
    name: 'hold-release-across-sessions',
    world: { sessions: [
      { initial: null, ops: [
        { m: 'setProgress', a: ['p-a', 't01', { positionMs: 120000, durationMs: 3600000, clientTag: 'tv' }] },
        { m: 'dismissProgress', a: ['p-a', 't01'] },
        { m: 'continueIdentities', a: ['p-a'] },
        { m: 'setProgress', a: ['p-a', 't02', { positionMs: 60000, durationMs: 3600000, clientTag: 'tv' }] },
        { m: 'dismissProgress', a: ['p-a', 't02'] },
      ] },
      { initial: '$prev', ops: [
        { m: 'progressFor', a: ['p-a', 't01'] },
        { m: 'continueIdentities', a: ['p-a'] },
        { m: 'setProgress', a: ['p-a', 't01', { positionMs: 180000, clientTag: 'web' }] },
        { m: 'continueIdentities', a: ['p-a'] },
        { m: 'setProgress', a: ['p-a', 't02', { positionMs: 60000, clientTag: 'web' }] },
        { m: 'continueIdentities', a: ['p-a'] },
      ] },
    ] },
  },

  // 6. Tail-drop near the end: a non-episode title at >= 97% of its duration leaves Continue
  //    Watching; episodes never drop; a dismissed tile stays out; zero progress never enters.
  {
    name: 'tail-drop-near-end',
    world: { sessions: [ { initial: { 'p-a': {
      t01: { positionMs: 3483000, watchedMs: 3483000, durationMs: 3600000, updatedAt: FIXED_NOW - 5000, lastWatchedAt: FIXED_NOW - 5000 },
      t02: { positionMs: 3456000, watchedMs: 3456000, durationMs: 3600000, updatedAt: FIXED_NOW - 4000, lastWatchedAt: FIXED_NOW - 4000 },
      t03: { positionMs: 3590000, watchedMs: 3590000, durationMs: 3600000, episode: { season: 1, episode: 2, title: 'Pilot' }, updatedAt: FIXED_NOW - 3000, lastWatchedAt: FIXED_NOW - 3000 },
      t04: { positionMs: 3590000, watchedMs: 3590000, updatedAt: FIXED_NOW - 2000, lastWatchedAt: FIXED_NOW - 2000 },
      t05: { positionMs: 100000, watchedMs: 100000, durationMs: 3600000, dismissedAt: FIXED_NOW - 1000, updatedAt: FIXED_NOW - 1000, lastWatchedAt: FIXED_NOW - 1000 },
      t06: { positionMs: 0, watchedMs: 0, durationMs: 3600000, updatedAt: FIXED_NOW - 500, lastWatchedAt: 0 },
    } }, ops: [
      { m: 'continueIdentities', a: ['p-a'] },
      { m: 'continueIdentities', a: ['p-a', 2] },
    ] } ] },
  },

  // 7. Breadcrumb throttle window: the first heartbeat logs, a small move inside the 120s gap
  //    stays silent, a >= 20s move logs, a later heartbeat past the gap logs again, and a >= 60s
  //    position change also emits the PROGRESS JUMP line.
  {
    name: 'throttle-window',
    world: { sessions: [ { initial: null, ops: [
      { m: 'setProgress', a: ['p-a', 't01', { positionMs: 30000, durationMs: 3600000, clientTag: 'tv' }] },
      { advanceMs: 60000, m: 'setProgress', a: ['p-a', 't01', { positionMs: 40000, clientTag: 'tv' }] },
      { advanceMs: 10000, m: 'setProgress', a: ['p-a', 't01', { positionMs: 65000, clientTag: 'tv' }] },
      { advanceMs: 200000, m: 'setProgress', a: ['p-a', 't01', { positionMs: 66000, clientTag: 'tv' }] },
      { m: 'setProgress', a: ['p-a', 't01', { positionMs: 200000, clientTag: 'tv' }] },
    ] } ] },
  },

  // 8. Empty-store recovery: an absent progress.json recovers to {} silently - zero-default reads,
  //    empty rails, false/null guards, and a flush with nothing dirty writes nothing.
  {
    name: 'empty-store-recovery',
    world: { sessions: [ { initial: null, ops: [
      { m: 'progressFor', a: ['p-a', 't01'] },
      { m: 'continueIdentities', a: ['p-a'] },
      { m: 'topWatchedIdentities', a: ['p-a', FIXED_NOW] },
      { m: 'tubeHistoryIds', a: ['p-a'] },
      { m: 'tubeHistoryEntry', a: ['p-a', 't01'] },
      { m: 'dismissProgress', a: ['p-a', 't01'] },
      { m: 'resetProgress', a: ['p-a', 't01'] },
      { m: 'purgeProgress', a: ['p-a', 'drop-all'] },
      { m: 'qualityFor', a: ['p-a', 't01'] },
      { m: 'flush', a: [] },
    ] } ] },
  },

  // 9. Corrupt-store recovery: invalid JSON recovers to {} and logs one read failure through the
  //    error channel; the session then writes a clean record and flushes it.
  {
    name: 'corrupt-store-recovery',
    world: { sessions: [ { initial: '{"p-a": {broken', ops: [
      { m: 'progressFor', a: ['p-a', 't01'] },
      { m: 'setProgress', a: ['p-a', 't01', { positionMs: 30000, durationMs: 60000, clientTag: 'tv' }] },
      { m: 'continueIdentities', a: ['p-a'] },
      { m: 'flush', a: [] },
    ] } ] },
  },

  // 10. Scalar-store fallback: valid JSON that is not an object (a bare string) recovers to {}
  //     SILENTLY - readJson's typeof check passes non-objects through without a log line.
  {
    name: 'scalar-store-fallback',
    world: { sessions: [ { initial: '"not-an-object"', ops: [
      { m: 'progressFor', a: ['p-a', 't01'] },
      { m: 'flush', a: [] },
    ] } ] },
  },

  // 11. Quality seam: qualityFor on an absent title is null; setQuality stores String(tier) with
  //     'auto'/falsy -> null; a falsy profileId guard; and a preference-only record still ranks
  //     through lastWatchedAt (which stays 0 for a record that never qualified).
  {
    name: 'quality-seam',
    world: { sessions: [ { initial: null, ops: [
      { m: 'qualityFor', a: ['p-a', 't01'] },
      { m: 'setQuality', a: ['p-a', 't01', '1080p'] },
      { m: 'qualityFor', a: ['p-a', 't01'] },
      { m: 'setQuality', a: ['p-a', 't02', 2.5] },
      { m: 'setQuality', a: ['p-a', 't03', 0] },
      { m: 'setQuality', a: ['p-a', 't04', 'auto'] },
      { m: 'setQuality', a: ['', 't05', 'x'] },
      { m: 'qualityFor', a: ['p-a', 't02'] },
      { m: 'topWatchedIdentities', a: ['p-a', FIXED_NOW] },
    ] } ] },
  },

  // 12. Top-watched window: the 30-day boundary is inclusive (exactly 30 days is inside, one ms
  //     less is out), legacy lastWatchedAt falls back to updatedAt for qualifying records, ties
  //     break by identity localeCompare, and setQuality's ??= ordering keeps a legacy record's
  //     watch date from being rewritten by a preference write.
  {
    name: 'top-watched-window',
    world: { sessions: [ { initial: { 'p-a': {
      t01: { positionMs: 100000, watchedMs: 100000, durationMs: 3600000, lastWatchedAt: FIXED_NOW - 1000, updatedAt: FIXED_NOW - 1000 },
      t02: { positionMs: 100000, watchedMs: 100000, durationMs: 3600000, lastWatchedAt: FIXED_NOW - WINDOW, updatedAt: FIXED_NOW - WINDOW },
      t03: { positionMs: 100000, watchedMs: 100000, durationMs: 3600000, lastWatchedAt: FIXED_NOW - WINDOW - 1, updatedAt: FIXED_NOW - WINDOW - 1 },
      t04: { positionMs: 90000, watchedMs: 90000, durationMs: 3600000, updatedAt: FIXED_NOW - 2000 },
      t05: { positionMs: 30000, watchedMs: 30000, durationMs: 3600000, updatedAt: FIXED_NOW - 2000 },
      t06: { positionMs: 100000, watchedMs: 100000, durationMs: 3600000, lastWatchedAt: 0, updatedAt: FIXED_NOW - 500 },
      t07: { positionMs: 100000, watchedMs: 100000, durationMs: 3600000, lastWatchedAt: FIXED_NOW - 5000, updatedAt: FIXED_NOW - 5000 },
      t08: { positionMs: 100000, watchedMs: 100000, durationMs: 3600000, lastWatchedAt: FIXED_NOW - 5000, updatedAt: FIXED_NOW - 5000 },
      t09: { positionMs: 90000, watchedMs: 0, durationMs: 3600000, updatedAt: FIXED_NOW - WINDOW - 1 },
    } }, ops: [
      { m: 'topWatchedIdentities', a: ['p-a'] },
      { m: 'topWatchedIdentities', a: ['p-a', FIXED_NOW, 2] },
      { m: 'setQuality', a: ['p-a', 't09', '720p'] },
      { m: 'topWatchedIdentities', a: ['p-a'] },
    ] } ] },
  },

  // 13. ScenixTube history sync: the 30s watchedMs floor, the stale-edit guard (at <= updatedAt
  //     ignored), yt:-prefix filtering, and tubeHistoryEntry's field mapping (undefined dropped).
  {
    name: 'tube-history-sync',
    world: { sessions: [ { initial: { 'p-a': {
      'yt:aaa': { positionMs: 5000, watchedMs: 45000, durationMs: 60000, updatedAt: FIXED_NOW - 5000, lastWatchedAt: 0 },
      'yt:bbb': { positionMs: 1000, watchedMs: 20000, durationMs: 30000, updatedAt: FIXED_NOW - 4000, lastWatchedAt: FIXED_NOW - 4000 },
      'mv:ccc': { positionMs: 100000, watchedMs: 100000, durationMs: 3600000, updatedAt: FIXED_NOW - 3000, lastWatchedAt: FIXED_NOW - 3000 },
    } }, ops: [
      { m: 'tubeHistoryIds', a: ['p-a'] },
      { m: 'syncTubeHistory', a: ['p-a', 'yt:bbb', { at: FIXED_NOW - 1000, positionMs: 15000, durationMs: 30000 }] },
      { m: 'syncTubeHistory', a: ['p-a', 'yt:bbb', { at: FIXED_NOW - 2000, positionMs: 99999, durationMs: 30000 }] },
      { m: 'tubeHistoryIds', a: ['p-a'] },
      { m: 'tubeHistoryEntry', a: ['p-a', 'yt:bbb'] },
      { m: 'tubeHistoryEntry', a: ['p-a', 'zzz'] },
    ] } ] },
  },

  // 14. Purge and reset: purgeProgress counts removals through dropFn (non-function -> 0, missing
  //     profile -> 0), resetProgress rewinds a title to "never started" keeping only the episode.
  {
    name: 'purge-and-reset',
    world: { sessions: [ { initial: { 'p-a': {
      t01: { positionMs: 100000, watchedMs: 100000, durationMs: 3600000, updatedAt: FIXED_NOW - 2000, lastWatchedAt: FIXED_NOW - 2000 },
      t02: { positionMs: 200000, watchedMs: 200000, durationMs: 3600000, episode: { season: 1, episode: 1, title: 'Pilot' }, updatedAt: FIXED_NOW - 1000, lastWatchedAt: FIXED_NOW - 1000 },
    } }, ops: [
      { m: 'purgeProgress', a: ['p-a', 'not-a-function'] },
      { m: 'purgeProgress', a: ['p-a', (id) => id === 't01'] },
      { m: 'continueIdentities', a: ['p-a'] },
      { m: 'purgeProgress', a: ['p-a', 'not-a-function'] },
      { m: 'purgeProgress', a: ['p-b', (id) => true] },
      { m: 'resetProgress', a: ['p-a', 't02'] },
      { m: 'continueIdentities', a: ['p-a'] },
      { m: 'resetProgress', a: ['p-a', 'zzz'] },
    ] } ] },
  },

  // 15. Episode resume: an episode patch addresses season/episode, a changed episode resets the
  //     playhead and logged time to zero while keeping the title, an episode record is exempt from
  //     the tail-drop, and an invalid season (0) is ignored - the record keeps no episode.
  {
    name: 'episode-resume',
    world: { sessions: [ { initial: null, ops: [
      { m: 'setProgress', a: ['p-a', 's1', { positionMs: 60000, durationMs: 2700000, episode: { season: 1, episode: 2, title: 'Pilot' }, clientTag: 'tv' }] },
      { m: 'progressFor', a: ['p-a', 's1'] },
      { m: 'setProgress', a: ['p-a', 's1', { episode: { season: 2, episode: 1, title: 'Premiere' }, positionMs: 30000, clientTag: 'tv' }] },
      { m: 'continueIdentities', a: ['p-a'] },
      { m: 'setProgress', a: ['p-a', 's1', { positionMs: 2619000, durationMs: 2700000, clientTag: 'tv' }] },
      { m: 'progressFor', a: ['p-a', 's1'] },
      { m: 'setProgress', a: ['p-a', 's2', { episode: { season: 0, episode: 5 }, positionMs: 10000, durationMs: 60000, clientTag: 'tv' }] },
      { m: 'progressFor', a: ['p-a', 's2'] },
    ] } ] },
  },

  // 16. watchMs additive delta: a live channel accumulates seconds between heartbeats, capped at
  //     10 minutes per post, and the accumulated record reaches Continue Watching and Top 10 by the
  //     same mechanism as a film.
  {
    name: 'watchms-additive-delta',
    world: { sessions: [ { initial: { 'p-a': {
      'ch:live': { positionMs: 0, watchedMs: 120000, durationMs: 0, updatedAt: FIXED_NOW - 60000, lastWatchedAt: FIXED_NOW - 60000 },
    } }, ops: [
      { m: 'setProgress', a: ['p-a', 'ch:live', { watchMs: 45000, clientTag: 'tv' }] },
      { m: 'continueIdentities', a: ['p-a'] },
      { m: 'setProgress', a: ['p-a', 'ch:live', { watchMs: 900000, clientTag: 'tv' }] },
      { m: 'topWatchedIdentities', a: ['p-a', FIXED_NOW] },
      { m: 'progressFor', a: ['p-a', 'ch:live'] },
    ] } ] },
  },
];

/** Run one session's ops against a store, stepping the shared clock when an op says advanceMs.
 *  Returns [{ m, a, value }] - the method, its args, and its return value. Functions inside `a`
 *  (purgeProgress dropFn) are dropped identically by JSON.stringify on both harness sides. */
export function applyOps(store, ops, clock) {
  const results = [];
  for (const op of ops) {
    if (op.advanceMs) clock.advance(op.advanceMs);
    const value = store[op.m](...op.a);
    results.push({ m: op.m, a: op.a, value });
  }
  return results;
}

/** The text a session seeds into the persisted store before construction:
 *  null -> no file, object -> JSON, string -> verbatim text, '$prev' -> previous session's output. */
export function initialText(session) {
  if (session.initial == null) return null;
  if (session.initial === '$prev') return '$prev';
  if (typeof session.initial === 'string') return session.initial;
  return JSON.stringify(session.initial, null, 1);
}
