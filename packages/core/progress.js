/*
 * packages/core/progress.js — Scenix v2 port of the progress section of hub/core/store.js (Scenix p81).
 *
 * PORT NOTE (read this first):
 * This file is a verbatim transcription of the p81 store's progress surface, with exactly one
 * structural change: every hub fact arrives as an injected dependency instead of a require() or an
 * fs call. This module has ZERO runtime imports. createProgressStore(deps) returns the progress
 * surface of p81's Store: { progress, writes, progressFor, setProgress, qualityFor, setQuality,
 * continueIdentities, tubeHistoryIds, syncTubeHistory, tubeHistoryEntry, topWatchedIdentities,
 * purgeProgress, dismissProgress, resetProgress, flush }.
 *
 * Deps seams (p81 store.js -> v2 deps key):
 *   readJson(this.progressFile, {}) at construction -> deps.readProgress(): the persisted
 *     progress.json text, or null when absent; may throw (host read failure). Absent / unreadable /
 *     unparseable / non-object JSON all recover to {} exactly like p81's readJson; only the
 *     ENOENT-vs-error logging distinction moves to the host (null = silent absence, matching p81's
 *     silent ENOENT branch).
 *   writeJsonAtomic(this.progressFile, this.progress) inside flush() -> deps.writeProgress(state):
 *     the host owns atomicity and permissions (p81 writes <file>.tmp then renames, mode 0600).
 *     May throw; flush catches, logs, re-marks every dirty key and returns false, exactly like p81.
 *   log(...) (console.log channel, ISO timestamp prepended) -> deps.log(...args): the store's own
 *     voice - PROGRESS breadcrumbs and PROGRESS JUMP lines. The host adds its own timestamp.
 *   console.error channel -> deps.logError(...args): read failures and flush failures.
 *   this.touch(ikey) (library.addedAt stamp for the just-added rail) -> deps.touchLibrary(identity),
 *     optional, default no-op: p81's setProgress/setQuality/syncTubeHistory also stamp the library;
 *     that section is out of this port, so a host without a library simply passes nothing.
 *
 * Not ported (hub-wide, outside the progress store): the library/list/reactions/profiles sections,
 * stats(), create()'s process.on('exit'/'SIGINT'/'SIGTERM') flush lifecycle (the host owns
 * shutdown), canonKind, writeJsonAtomic's fs mechanics, and flush()'s other three file branches
 * (this store owns only 'progress'; the dirty-set, debounce, failure re-mark and writes counter
 * are verbatim). The p81 file's 'use strict' is dropped: ES modules are always strict.
 *
 * Quirks kept verbatim, because the golden harness proves them case by case:
 *  1. A backward position jump is STORED, not refused: the patch value wins even when it is far
 *     behind; only the PROGRESS JUMP log (|delta| >= 60s, either direction) names the move.
 *  2. dismissedAt survives a final heartbeat at the same playhead, but any real advance (delta > 0
 *     or positionMs > stored) clears it - "re-arm happens by watching".
 *  3. lastWatchedAt refreshes only when `advanced` and max(positionMs, watchedMs) >= 60s; otherwise
 *     the legacy rule reads max(positionMs, watchedMs) >= 60s ? updatedAt : 0 for entries that
 *     never had a lastWatchedAt field.
 *  4. watchMs is an ADDITIVE delta capped at 10 minutes per post (a live channel has no playhead).
 *  5. quality: a patch that says nothing keeps cur.quality || null; 'auto' or falsy stores null;
 *     String() coerces every stored choice (2.5 becomes "2.5", -3 becomes "-3", 0 becomes null).
 *  6. progressFor returns a fresh normalized copy (positionMs/watchedMs/durationMs/tier?/episode);
 *     an absent entry gets the zero-default object, and the copy drops quality/updatedAt/
 *     lastWatchedAt/dismissedAt/title/type.
 *  7. continueIdentities tail-drop: a non-episode title at >= 97% of its duration leaves the rail;
 *     episodes never drop; zero-progress entries never enter.
 *  8. setQuality mutates the stored entry in place and computes lastWatchedAt BEFORE stamping
 *     updatedAt, so a preference write cannot rewrite a legacy record's watch date.
 *  9. syncTubeHistory ignores edits with at <= current.updatedAt (stale last-write-wins), floors
 *     watchedMs at 30s, and lastWatchedAt = max(legacy, qualifying ? edit.at : 0).
 * 10. tubeHistoryIds is a view over progress entries (yt: prefix, watchedMs >= 30s), independent
 *     of Continue Watching dismissal.
 * 11. resetProgress keeps the episode and drops everything else (durationMs, quality, tier, title,
 *     dismissedAt, lastWatchedAt): starting over means the record starts over.
 * 12. Breadcrumb throttle: module-scope progSeen Map (p81 runs one Store per process); logs when
 *     there is no previous line, the gap exceeds 120s, or the playhead moved >= 20s. The harness
 *     gives every case a fresh module instance on both sides, so the Map never crosses cases.
 * 13. flush() copies then clears the dirty set BEFORE writing; on write failure it re-marks every
 *     key and returns false; an empty dirty set returns true without writing; the debounce timer
 *     is unref'd when the runtime allows it.
 * 14. topWatchedIdentities excludes at < now - 30 days (exactly 30 days is inside), ties break by
 *     identity localeCompare, and `now` defaults to Date.now() at call time - no clock seam, the
 *     harness freezes the global exactly like ranking-golden does.
 *
 * ---------------------------------------------------------------------------
 * The original p81 header, kept verbatim as the store's documentation:
 *
 * core/store.js — the hub's only memory across restarts. JSON files under hub/data/.
 *
 *   data/library.json    { "<identity>": <addedAt ms> }   first time the hub ever saw that identity
 *   data/progress.json   { "<profile>": { "<identity>": { positionMs, watchedMs, updatedAt, lastWatchedAt?, dismissedAt? } } }
 *   data/list.json       { "<profile>": { ids, tubeEdits } } My List and ScenixTube edit timestamps
 *                        Older profiles may still have a plain array of identities, newest first.
 *   data/reactions.json  { "<profile>": { "<identity>": { reaction?, seenAt? } } } likes/loves/dislikes and seen
 *   data/profiles.json   optional runtime override of hub/profiles.json (merged by profile id)
 *   hub/profiles.json    the household itself - NOT in the repo (real names), so hub/profiles.example.json
 *                        (generic ids) ships instead and is the fallback when the real one is absent
 *
 * Writes are debounced (400 ms) and atomic: write <file>.tmp then rename, so a crash mid-write
 * cannot corrupt the library. Nothing here knows about providers, rows or rules.
 */

const FLUSH_MS = 400;
const TOP_WATCH_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const TOP_WATCH_MIN_MS = 60 * 1000;

/* Heartbeats used to land in this file without a sound, so a device we cannot reach - the television, with
   no adb cable on this machine - left nothing behind but the finished record. A press that resumed and a
   press that started over wrote the same JSON shape minutes apart, indistinguishable afterwards. These two
   lines make every viewing audible in hub.log: the first heartbeat after silence states where the film was
   considered to be when play began, which is exactly the question a resume complaint asks, and the follow
   lines prove whether the playhead then moved at all. Silent again once a title stops being touched. */
const PROG_BREADCRUMB_GAP_MS = 120e3;
const PROG_BREADCRUMB_MOVE_MS = 20e3;
const progSeen = new Map();
function progressBreadcrumb(profileId, identity, entry, clientTag, log) {
  const key = profileId + '|' + identity;
  const prev = progSeen.get(key);
  const now = Date.now();
  if (!prev || now - prev.at > PROG_BREADCRUMB_GAP_MS
      || Math.abs(entry.positionMs - prev.pos) >= PROG_BREADCRUMB_MOVE_MS) {
    // The client tag matters more than it looks: one profile is watched from several screens at once,
    // and interleaved heartbeats without names made a resume question unanswerable even with the
    // breadcrumbs in place - three devices' positions braided into one stream of numbers.
    log('PROGRESS', identity, 'profile=' + profileId,
      'pos=' + Math.round((entry.positionMs || 0) / 1000) + 's/'
      + Math.round((entry.durationMs || 0) / 1000) + 's',
      'client=' + (clientTag || 'unknown'));
    progSeen.set(key, { at: now, pos: entry.positionMs || 0 });
  }
}

function lastWatchedAt(entry) {
  if (entry.lastWatchedAt != null) return Number(entry.lastWatchedAt);
  // Legacy TV and web clients saved playback position or elapsed time without a separate date.
  return Math.max(Number(entry.positionMs) || 0, Number(entry.watchedMs) || 0) >= TOP_WATCH_MIN_MS
    ? Number(entry.updatedAt) || 0 : 0;
}

// p81's readJson(this.progressFile, {}) at the text seam: absent text, unreadable text, unparseable
// text and non-object JSON all recover to {}; only the host distinguishes ENOENT from an error when
// it decides what readProgress() returns (null) versus what it reports through logError.
function recoverProgress(readProgress, logError) {
  let raw;
  try {
    raw = readProgress();
  } catch (e) {
    logError('store read failed', e && e.message);
    return {};
  }
  if (raw == null) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    logError('store read failed', e && e.message);
    return {};
  }
}

export function createProgressStore(deps) {
  const d = deps || {};
  for (const key of ['readProgress', 'writeProgress', 'log', 'logError']) {
    if (d[key] == null) throw new TypeError('createProgressStore: missing deps.' + key);
  }
  // p81's this.touch(ikey): the library section stamps addedAt beside progress writes. Out of this
  // port; a host with a library passes touchLibrary, a host without one passes nothing.
  const touchLibrary = typeof d.touchLibrary === 'function' ? d.touchLibrary : null;
  const log = (...a) => d.log(...a);
  const logError = (...a) => d.logError(...a);

  // p81: this.progress = readJson(this.progressFile, {}); // profile -> identity -> progress
  const progress = recoverProgress(d.readProgress, logError);

  let dirty = new Set();
  let timer = null;
  let writes = 0;

  function markDirty(what) {
    dirty.add(what);
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, FLUSH_MS);
    if (timer.unref) timer.unref();
  }

  // p81 flush() owns four files; this port owns only 'progress'. The copy-then-clear order, the
  // failure re-mark and the writes counter are verbatim - they are the crash-safety contract.
  function flush() {
    if (!dirty.size) return true;
    const what = new Set(dirty);
    dirty.clear();
    try {
      if (what.has('progress')) d.writeProgress(progress);
      writes++;
      return true;
    } catch (e) {
      logError('store flush failed:', e && e.message);
      for (const key of what) markDirty(key);
      return false;
    }
  }

  // ---- progress per profile -----------------------------------------------------------------------

  function progressFor(profileId, identity) {
    const p = (progress[String(profileId)] || {})[String(identity)];
    return p
      ? { positionMs: p.positionMs || 0, watchedMs: p.watchedMs || 0, durationMs: p.durationMs || 0,
          ...(p.tier === 3 ? { tier: 3 } : {}),
        episode: p.episode || null }
      : { positionMs: 0, watchedMs: 0, durationMs: 0, episode: null };
  }

  function setProgress(profileId, identity, patch) {
    if (!profileId || !identity) return null;
    const pkey = String(profileId);
    const ikey = String(identity);
    progress[pkey] = progress[pkey] || {};
    const cur = progress[pkey][ikey] || { positionMs: 0, watchedMs: 0 };
    // `watchedMs` is a running total (both clients send their own max-position), but `watchMs` is an
    // ADDITIVE delta: a live channel has no playhead to carry, so the only honest record of watching
    // is seconds accumulated between heartbeats. Channels therefore reach Continue Watching and the
    // last-watched channel with the same mechanism as a film, instead of never being recorded at all.
    const time = (value, fallback) => value != null && Number.isFinite(Number(value))
      ? Math.max(0, Number(value)) : fallback;
    const delta = Math.min(10 * 60e3, time(patch.watchMs, 0));
    const addressed = patch.episode && typeof patch.episode === 'object' ? patch.episode : patch;
    const season = Number(addressed.season);
    const episode = Number(addressed.episode);
    const hasEpisode = Number.isInteger(season) && season > 0 && Number.isInteger(episode) && episode > 0;
    const changedEpisode = hasEpisode && cur.episode
      && (season !== cur.episode.season || episode !== cur.episode.episode);
    const entry = hasEpisode
      ? { season, episode, title: (addressed !== patch && addressed.title)
        || (!changedEpisode && cur.episode?.title) || null }
      : cur.episode || null;
    const positionMs = time(patch.positionMs, changedEpisode ? 0 : cur.positionMs || 0);
    const watchedMs = time(patch.watchedMs, changedEpisode ? 0 : cur.watchedMs || 0) + delta;
    const updatedAt = Date.now();
    const advanced = delta > 0 || positionMs > (changedEpisode ? 0 : cur.positionMs || 0)
      || watchedMs > (changedEpisode ? 0 : cur.watchedMs || 0);
    const next = {
      positionMs,
      ...(patch.tier === 3 || cur.tier === 3 ? { tier: 3 } : {}),
      watchedMs,
      durationMs: time(patch.durationMs, 0) || (!changedEpisode && cur.durationMs) || 0,
      // The picture level picked for this title survives every heartbeat that says nothing about it.
      // Rebuilding this object without the key would silently return a forced 720p to "auto" the moment
      // the viewer pressed pause.
      quality: patch.quality !== undefined
        ? (patch.quality && patch.quality !== 'auto' ? String(patch.quality) : null)
        : (cur.quality || null),
      // Which episode of a series this person stopped on, so the next Play press resumes that episode
      // instead of restarting S01E01 three seasons in.
      episode: entry,
      updatedAt,
      // A short start of the next episode should not erase a qualifying watch of this series.
      lastWatchedAt: advanced && Math.max(positionMs, watchedMs) >= TOP_WATCH_MIN_MS
        ? updatedAt : lastWatchedAt(cur),
    };
    // A final heartbeat at the same playhead must not undo a dismissal from another screen.
    if (cur.dismissedAt && !changedEpisode && !(delta > 0 || positionMs > (cur.positionMs || 0))) {
      next.dismissedAt = cur.dismissedAt;
    }
    progress[pkey][ikey] = next;
    if (touchLibrary) touchLibrary(ikey);
    markDirty('progress');
    // A playhead that moves by whole minutes between heartbeats is not playback: it is a seek, a
    // restart, or a client reporting somebody else's timebase. The resume complaint lived inside
    // exactly such an unexplained move (a stored 9307s arriving as 5481s, then 0s, then 5945s within
    // twenty seconds), so every jump of a minute or more now names itself the moment it lands.
    const fromPos = changedEpisode ? 0 : (cur.positionMs || 0);
    if (Math.abs(positionMs - fromPos) >= 60e3) {
      log('PROGRESS JUMP', ikey, 'profile=' + pkey,
        'from=' + Math.round(fromPos / 1000) + 's',
        'to=' + Math.round(positionMs / 1000) + 's',
        'delta=' + Math.round((positionMs - fromPos) / 1000) + 's',
        'client=' + ((patch && patch.clientTag) || 'unknown'));
    }
    progressBreadcrumb(pkey, ikey, next, patch && patch.clientTag, log);
    return next;
  }

  /**
   * The picture level this viewer picked for THIS title, or null for "auto".
   *
   * Per title rather than a profile preference because that is how the complaint arrived: "when I feel
   * that there is more buffering then allow me to change video resolution from 'auto' to my choice for
   * that particular title". A 4K film they have the bandwidth for and a soap episode they do not are two
   * different decisions, and a global switch would make one of them wrong tomorrow.
   */
  function qualityFor(profileId, identity) {
    const p = (progress[String(profileId)] || {})[String(identity)];
    return p && p.quality ? p.quality : null;
  }

  function setQuality(profileId, identity, tier) {
    if (!profileId || !identity) return null;
    const pkey = String(profileId);
    const ikey = String(identity);
    progress[pkey] = progress[pkey] || {};
    const cur = progress[pkey][ikey] || { positionMs: 0, watchedMs: 0 };
    // "auto" is stored as no choice at all: the record then says what the hub actually means by it,
    // which is "no override", rather than a string every reader has to remember to special-case.
    cur.quality = tier && tier !== 'auto' ? String(tier) : null;
    // Keep the old playback timestamp before a preference write changes updatedAt on older records.
    cur.lastWatchedAt ??= lastWatchedAt(cur);
    cur.updatedAt = Date.now();
    progress[pkey][ikey] = cur;
    if (touchLibrary) touchLibrary(ikey);
    markDirty('progress');
    return cur.quality;
  }

  /** Identities this profile has started but not finished, most recent first. */
  function continueIdentities(profileId, limit = 20) {
    const p = progress[String(profileId)] || {};
    return Object.entries(p)
      // A tile the viewer dismissed from Continue watching stays out — but only until they press
      // the title again: setProgress clears dismissedAt, so resuming re-arms the row, position and
      // all. That is the Netflix semantic: "get this off my home", not "erase that I ever watched it".
      .filter(([, v]) => (v.watchedMs > 0 || v.positionMs > 0) && !v.dismissedAt
        && (v.episode || !v.durationMs || v.positionMs < v.durationMs * 0.97))
      .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
      .slice(0, limit)
      .map(([identity]) => identity);
  }

  /** ScenixTube History includes finished clips and is independent of Continue Watching dismissal. */
  function tubeHistoryIds(profileId, limit = 100) {
    // p81 named this local `progress`, shadowing the field; a closure needs a distinct name.
    const prog = progress[String(profileId)] || {};
    return Object.entries(prog)
      .filter(([identity, entry]) => identity.startsWith('yt:') && Number(entry?.watchedMs) >= 30000)
      .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
      .slice(0, limit)
      .map(([identity]) => identity);
  }

  function syncTubeHistory(profileId, identity, edit) {
    const pkey = String(profileId);
    const entries = Object.hasOwn(progress, pkey) ? progress[pkey] : (progress[pkey] = {});
    const current = entries[identity] || {};
    if (edit.at <= (current.updatedAt || 0)) return;
    const watchedMs = Math.max(current.watchedMs || 0, 30000);
    entries[identity] = {
      ...current,
      positionMs: edit.positionMs,
      durationMs: edit.durationMs || current.durationMs || 0,
      watchedMs,
      updatedAt: edit.at,
      lastWatchedAt: Math.max(lastWatchedAt(current), Math.max(edit.positionMs, watchedMs) >= TOP_WATCH_MIN_MS ? edit.at : 0),
    };
    if (touchLibrary) touchLibrary(identity);
    markDirty('progress');
  }

  function tubeHistoryEntry(profileId, identity) {
    const { positionMs, durationMs, updatedAt } = progress[String(profileId)]?.[identity] || {};
    return { positionMs, durationMs, at: updatedAt };
  }

  /**
   * Rank recent, meaningful playback for ONE profile. A title watched on somebody else's profile does
   * not climb this person's Top 10: the household shares the box, not each other's histories. A
   * protected profile contributes only while it is viewing its own row, exactly as before.
   */
  function topWatchedIdentities(profileId, now = Date.now(), limit = 30) {
    const ranked = new Map();
    for (const [identity, entry] of Object.entries(progress[String(profileId)] || {})) {
      if (!entry) continue;
      const at = lastWatchedAt(entry);
      if (!Number.isFinite(at) || at <= 0 || at < now - TOP_WATCH_WINDOW_MS) continue;
      ranked.set(identity, { identity, latest: at });
    }
    return [...ranked.values()]
      .sort((a, b) => b.latest - a.latest || a.identity.localeCompare(b.identity))
      .slice(0, limit)
      .map(({ identity }) => identity);
  }

  /** Drop every stored record for one profile that `dropFn` refuses to keep, e.g. the dark-red
   *  footprint a profile erased by turning its adult switch off. Returns how many went. */
  function purgeProgress(profileId, dropFn) {
    const bucket = progress[String(profileId)];
    if (!bucket || typeof dropFn !== 'function') return 0;
    let removed = 0;
    for (const identity of Object.keys(bucket)) {
      if (dropFn(identity, bucket[identity])) { delete bucket[identity]; removed++; }
    }
    if (removed) markDirty('progress');
    return removed;
  }

  /**
   * "Remove from Continue watching": keep the position (they may press the title tomorrow), stop
   * the tile from standing on the home page. Re-arm happens by watching: any real progress post
   * clears the flag, exactly like the shelf a Netflix title hops back onto after one more episode.
   */
  function dismissProgress(profileId, identity) {
    const pkey = String(profileId); const ikey = String(identity);
    const cur = (progress[pkey] || {})[ikey];
    if (!cur) return false;
    cur.dismissedAt = Date.now();
    markDirty('progress');
    return true;
  }

  /**
   * Rewind a title to "never started": the Resume button becomes Play again, the row tile's bar
   * empties, and a dismissed tile re-arms if it had been hidden. Watched time for the record is
   * zeroed too — starting over means the record starts over.
   */
  function resetProgress(profileId, identity) {
    const pkey = String(profileId); const ikey = String(identity);
    const cur = (progress[pkey] || {})[ikey];
    if (!cur) return null;
    progress[pkey][ikey] = {
      positionMs: 0, watchedMs: 0, updatedAt: Date.now(), episode: cur.episode || null,
    };
    markDirty('progress');
    return progress[pkey][ikey];
  }

  return {
    // The live progress state (p81: this.progress). Hosts and the golden harness read it directly.
    get progress() { return progress; },
    get writes() { return writes; },
    progressFor,
    setProgress,
    qualityFor,
    setQuality,
    continueIdentities,
    tubeHistoryIds,
    syncTubeHistory,
    tubeHistoryEntry,
    topWatchedIdentities,
    purgeProgress,
    dismissProgress,
    resetProgress,
    flush,
  };
}

export default createProgressStore;
