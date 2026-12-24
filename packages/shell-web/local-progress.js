/*
 * local-progress.js - the storage seam between the p81 progress ruleset and browser localStorage.
 *
 * r307 ownership ruling. "What whom watched up to where" had three parallel branches before this
 * round: core/progress.js (the golden-tested p81 port, zero importers), the player's own global
 * identity -> {ms, ts} map, and mock-source's seeded fixture facts. The user-visible leak was the
 * second branch having no profile dimension at all: Ruhi resuming a title got Aarav's position,
 * against the dxbi law "viewers stay apart" (CHANGELOG L217/L240) and "a new viewer starts with
 * an empty Continue Watching" (L292).
 *
 * The split, written down once:
 *   - packages/core/progress.js owns the RULESET and the record shape ({profileId: {identity:
 *     entry}}, backward jumps stored, dismissal re-arm, top-watch windows). Untouched here.
 *   - THIS module owns the STORAGE SEAM: which key persists what, the one-time migration off the
 *     legacy global map, and the flush discipline (writes land synchronously so a toast or an
 *     assertion right after a mutation never reads a stale store).
 *   - screens/player.js owns the resume POLICY only (RESUME_MIN_MS / RESUME_TAIL_MS arithmetic).
 *   - core/mock-source.js keeps its seeded fixture facts for the continue rail; making real
 *     watching shape those rails is a separate, later round on purpose.
 *
 * Keys: 'scenix.progress.v2' holds the p81 shape. 'scenix.progress' is the legacy wave-14 map
 * (identity -> {ms, ts}); the first read under a booted profile imports every recognizable entry
 * into that profile's namespace once and removes the key. Unrecognized payloads are left alone so
 * a future format change cannot delete somebody else's data.
 */
import { createProgressStore } from '../core/progress.js';

export const KEYS = { legacy: 'scenix.progress', current: 'scenix.progress.v2' };

let store = null;
let logLines = 0;

function lsGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function lsSet(key, value) {
  try { localStorage.setItem(key, value); } catch { /* private mode: resume stays unavailable */ }
}
function lsDel(key) {
  try { localStorage.removeItem(key); } catch { /* nothing to drop */ }
}

function ensureStore() {
  if (store) return store;
  store = createProgressStore({
    readProgress: () => lsGet(KEYS.current),
    writeProgress: (state) => lsSet(KEYS.current, JSON.stringify(state)),
    /* The breadcrumbs and PROGRESS JUMP lines were written for a hub-side console. Here they fire
       on every heartbeat save, so count them instead of printing: a debug dump can still say how
       much noise passed without the player console filling with progress chatter. */
    log: () => { logLines++; },
    logError: () => { logLines++; },
  });
  return store;
}

/* One-time import of the legacy global map into whichever profile boots first after the upgrade.
   Idempotent by construction: an entry already carrying a position is skipped, and the legacy key
   only disappears when every top-level entry was recognized. */
function migrateLegacyInto(profileId) {
  const raw = lsGet(KEYS.legacy);
  if (!raw) return;
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { lsDel(KEYS.legacy); return; }
  const keys = Object.keys(parsed);
  const entries = [];
  for (const [identity, value] of Object.entries(parsed)) {
    if (value && typeof value === 'object' && typeof value.ms === 'number' && isFinite(value.ms)) {
      entries.push([identity, value]);
    }
  }
  if (entries.length === 0) return; /* unknown payload: keep the key for a future reader */
  const s = ensureStore();
  for (const [identity, value] of entries) {
    const cur = s.progressFor(profileId, identity);
    if (cur.positionMs <= 0) {
      s.setProgress(profileId, identity, { positionMs: Math.round(value.ms), watchedMs: Math.round(value.ms) });
    }
  }
  if (entries.length === keys.length) lsDel(KEYS.legacy);
  s.flush();
}

/** The saved resume point in milliseconds for one identity under one profile, or null for "clean start". */
export function seedFor(profileId, identity) {
  if (!profileId || !identity) return null;
  const s = ensureStore();
  migrateLegacyInto(String(profileId));
  const entry = s.progressFor(String(profileId), String(identity));
  return entry.positionMs > 0 ? entry.positionMs : null;
}

/** Record a playhead. Mirrors the r206 storage-owner rule: a zero-position write records nothing. */
export function remember(profileId, identity, ms) {
  if (!profileId || !identity) return;
  if (!(typeof ms === 'number' && isFinite(ms) && ms > 0)) return;
  const s = ensureStore();
  s.setProgress(String(profileId), String(identity), { positionMs: Math.round(ms) });
  s.flush();
}

/** Finish line: zero the position and watched time. The p81 contract keeps the row (episode context
    survives), and a zeroed row seeds nothing and leaves the continue list, so the observable effect
    matches the old delete. */
export function forget(profileId, identity) {
  if (!profileId || !identity) return;
  const s = ensureStore();
  s.resetProgress(String(profileId), String(identity));
  s.flush();
}

/** Settings "Clear cache": wipe every profile namespace and any leftover legacy map, synchronously,
    so the toast sentence ("resume points are empty") is true the moment it appears. */
export function clearAll() {
  const s = ensureStore();
  for (const pid of Object.keys(s.progress)) {
    s.purgeProgress(pid, () => true);
    /* purgeProgress empties the bucket but keeps the profile key; an emptied namespace carries
       no information and would otherwise linger forever in the persisted shape, so drop it here. */
    if (Object.keys(s.progress[pid] || {}).length === 0) delete s.progress[pid];
  }
  lsDel(KEYS.legacy);
  s.flush();
}

/** Debug surface for proofs and audits: write counter, silent breadcrumb count, raw persisted text. */
export function debug() {
  return { writes: store ? store.writes : 0, breadcrumbs: logLines, raw: lsGet(KEYS.current) };
}
