'use strict';
/*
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

const fs = require('fs');
const path = require('path');

const log = (...a) => console.log(new Date().toISOString(), ...a);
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
function progressBreadcrumb(profileId, identity, entry, clientTag) {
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

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(new Date().toISOString(), 'store read failed', file, e.message);
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // These files are the household itself: which titles were watched, where, which profiles exist and
  // what each one prefers. They are read by the same owner process that wrote them, so they get the
  // same owner-only mode settings.js gives settings.json — rename replaces the inode, and chmod makes
  // an older 0644 file (written by an earlier build) private again too.
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1), { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch (e) { /* a filesystem without chmod; write still succeeded */ }
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (e) { /* rename already carried the mode */ }
}

/**
 * The only two bands a profile can belong to, spelled one way. `kind` arrives from seed files, override
 * files, PUT bodies and hand edits, and every guard downstream (rowVisible in index.js,
 * rules/maturity.js, rules/kids_allowlist.js) compares it strictly; a "Kids" stored with a capital K
 * once read as an adult and put adult shelves on a child's home. Canonicalise on every write and on
 * every read, so those strict comparisons stay true.
 */
function canonKind(value) {
  return String(value == null ? '' : value).trim().toLowerCase() === 'kids' ? 'kids' : 'adult';
}

class Store {
  constructor(root, options = {}) {
    this.root = root;
    this.dataDir = options.dataDir || path.join(root, 'data');
    this.libraryFile = path.join(this.dataDir, 'library.json');
    this.progressFile = path.join(this.dataDir, 'progress.json');
    this.listFile = path.join(this.dataDir, 'list.json');
    this.reactionsFile = path.join(this.dataDir, 'reactions.json');
    this.profilesSeedFile = options.profilesSeedFile || process.env.PROFILES_SEED_FILE || path.join(root, 'profiles.json');
    this.profilesExampleFile = options.profilesExampleFile || path.join(root, 'profiles.example.json');
    this.profilesFile = path.join(this.dataDir, 'profiles.json');
    fs.mkdirSync(this.dataDir, { recursive: true });

    this.library = readJson(this.libraryFile, {}); // identity -> addedAt(ms)
    this.progress = readJson(this.progressFile, {}); // profile -> identity -> progress
    this.list = readJson(this.listFile, {}); // profile -> [identity, …] newest first
    this.reactions = readJson(this.reactionsFile, {}); // profile -> identity -> { reaction?, seenAt? }
    this._dirty = new Set();
    this._timer = null;
    this._profiles = null;
    this._seedLogged = false;
    this.writes = 0;
  }

  // ---- addedAt: first time the hub sees an identity -----------------------------------------------

  /** Record that the hub just saw `identity`; returns its (possibly new) addedAt. */
  touch(identity) {
    if (!identity) return null;
    const key = String(identity);
    if (this.library[key] == null) {
      this.library[key] = Date.now();
      this._markDirty('library');
    }
    return this.library[key];
  }

  /** Touch a batch of items and stamp item.addedAt in place. Returns the count first seen. */
  touchItems(items) {
    let fresh = 0;
    for (const it of items) {
      if (!it || !it.identity) continue;
      const before = this.library[String(it.identity)];
      const at = this.touch(it.identity);
      it.addedAt = at;
      if (before == null) fresh++;
    }
    return fresh;
  }

  addedAt(identity) {
    return this.library[String(identity)];
  }

  librarySize() {
    return Object.keys(this.library).length;
  }

  // ---- progress per profile -----------------------------------------------------------------------

  progressFor(profileId, identity) {
    const p = (this.progress[String(profileId)] || {})[String(identity)];
    return p
      ? { positionMs: p.positionMs || 0, watchedMs: p.watchedMs || 0, durationMs: p.durationMs || 0,
          ...(p.tier === 3 ? { tier: 3 } : {}),
        episode: p.episode || null }
      : { positionMs: 0, watchedMs: 0, durationMs: 0, episode: null };
  }

  setProgress(profileId, identity, patch) {
    if (!profileId || !identity) return null;
    const pkey = String(profileId);
    const ikey = String(identity);
    this.progress[pkey] = this.progress[pkey] || {};
    const cur = this.progress[pkey][ikey] || { positionMs: 0, watchedMs: 0 };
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
    this.progress[pkey][ikey] = next;
    this.touch(ikey);
    this._markDirty('progress');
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
    progressBreadcrumb(pkey, ikey, next, patch && patch.clientTag);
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
  qualityFor(profileId, identity) {
    const p = (this.progress[String(profileId)] || {})[String(identity)];
    return p && p.quality ? p.quality : null;
  }

  setQuality(profileId, identity, tier) {
    if (!profileId || !identity) return null;
    const pkey = String(profileId);
    const ikey = String(identity);
    this.progress[pkey] = this.progress[pkey] || {};
    const cur = this.progress[pkey][ikey] || { positionMs: 0, watchedMs: 0 };
    // "auto" is stored as no choice at all: the record then says what the hub actually means by it,
    // which is "no override", rather than a string every reader has to remember to special-case.
    cur.quality = tier && tier !== 'auto' ? String(tier) : null;
    // Keep the old playback timestamp before a preference write changes updatedAt on older records.
    cur.lastWatchedAt ??= lastWatchedAt(cur);
    cur.updatedAt = Date.now();
    this.progress[pkey][ikey] = cur;
    this.touch(ikey);
    this._markDirty('progress');
    return cur.quality;
  }

  /** Identities this profile has started but not finished, most recent first. */
  continueIdentities(profileId, limit = 20) {
    const p = this.progress[String(profileId)] || {};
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
  tubeHistoryIds(profileId, limit = 100) {
    const progress = this.progress[String(profileId)] || {};
    return Object.entries(progress)
      .filter(([identity, entry]) => identity.startsWith('yt:') && Number(entry?.watchedMs) >= 30000)
      .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
      .slice(0, limit)
      .map(([identity]) => identity);
  }

  syncTubeHistory(profileId, identity, edit) {
    const pkey = String(profileId);
    const entries = Object.hasOwn(this.progress, pkey) ? this.progress[pkey] : (this.progress[pkey] = {});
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
    this.touch(identity);
    this._markDirty('progress');
  }

  tubeHistoryEntry(profileId, identity) {
    const { positionMs, durationMs, updatedAt } = this.progress[String(profileId)]?.[identity] || {};
    return { positionMs, durationMs, at: updatedAt };
  }

  /**
   * Rank recent, meaningful playback for ONE profile. A title watched on somebody else's profile does
   * not climb this person's Top 10: the household shares the box, not each other's histories. A
   * protected profile contributes only while it is viewing its own row, exactly as before.
   */
  topWatchedIdentities(profileId, now = Date.now(), limit = 30) {
    const ranked = new Map();
    for (const [identity, entry] of Object.entries(this.progress[String(profileId)] || {})) {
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
  purgeProgress(profileId, dropFn) {
    const bucket = this.progress[String(profileId)];
    if (!bucket || typeof dropFn !== 'function') return 0;
    let removed = 0;
    for (const identity of Object.keys(bucket)) {
      if (dropFn(identity, bucket[identity])) { delete bucket[identity]; removed++; }
    }
    if (removed) this._markDirty('progress');
    return removed;
  }

  /**
   * "Remove from Continue watching": keep the position (they may press the title tomorrow), stop
   * the tile from standing on the home page. Re-arm happens by watching: any real progress post
   * clears the flag, exactly like the shelf a Netflix title hops back onto after one more episode.
   */
  dismissProgress(profileId, identity) {
    const pkey = String(profileId); const ikey = String(identity);
    const cur = (this.progress[pkey] || {})[ikey];
    if (!cur) return false;
    cur.dismissedAt = Date.now();
    this._markDirty('progress');
    return true;
  }

  // ---- reactions and seen state per profile -------------------------------------------------------
  //
  // Like / love / dislike and "seen" are the profile's own signals. They live beside progress and
  // My List for the same reason: the living room, the bedroom and the browser must agree about what
  // this person liked, and a recommendation that disagreed would be a different person's taste.

  reactionsFor(profileId) {
    return this.reactions[String(profileId)] || {};
  }

  reactionFor(profileId, identity) {
    const e = this.reactionsFor(profileId)[String(identity)];
    return e && (e.reaction === 'like' || e.reaction === 'love' || e.reaction === 'dislike')
      ? e.reaction : null;
  }

  seenFor(profileId, identity) {
    const e = this.reactionsFor(profileId)[String(identity)];
    return Boolean(e && e.seenAt);
  }

  /** Set or clear a reaction; returns the new reaction (null for none). */
  setReaction(profileId, identity, reaction) {
    if (!profileId || !identity) return null;
    const pkey = String(profileId);
    const ikey = String(identity);
    const p = this.reactions[pkey] || (this.reactions[pkey] = {});
    const cur = p[ikey] || {};
    const next = { ...cur };
    if (reaction === 'like' || reaction === 'love' || reaction === 'dislike') next.reaction = reaction;
    else delete next.reaction;
    next.updatedAt = Date.now();
    if (!next.reaction && !next.seenAt) delete p[ikey];
    else p[ikey] = next;
    this.touch(ikey);
    this._markDirty('reactions');
    return next.reaction || null;
  }

  /** Mark a title (or the current episode) seen, or clear the mark. */
  setSeen(profileId, identity, seen) {
    if (!profileId || !identity) return false;
    const pkey = String(profileId);
    const ikey = String(identity);
    const p = this.reactions[pkey] || (this.reactions[pkey] = {});
    const cur = p[ikey] || {};
    const next = { ...cur };
    if (seen) next.seenAt = Date.now(); else delete next.seenAt;
    next.updatedAt = Date.now();
    if (!next.reaction && !next.seenAt) delete p[ikey];
    else p[ikey] = next;
    this.touch(ikey);
    this._markDirty('reactions');
    return Boolean(next.seenAt);
  }

  // ---- My List per profile ------------------------------------------------------------------------
  //
  // On the hub, not on the screen: a list you build in the living room is a lie if the bedroom TV
  // and the browser say it is empty. The array is newest-first so the row reads like the shelf a
  // person just stocked.

  myListIds(profileId, limit = 200) {
    const entry = this.list[String(profileId)];
    return (Array.isArray(entry) ? entry : entry?.ids || []).slice(0, limit);
  }

  inList(profileId, identity) {
    return this.myListIds(profileId, 1000).includes(String(identity));
  }

  /** Put (or keep) a title in the list. Returns whether this call changed anything. */
  listAdd(profileId, identity) {
    return this._setList(profileId, identity, true);
  }

  listRemove(profileId, identity) {
    return this._setList(profileId, identity, false);
  }

  tubeListEditedAt(profileId, identity) {
    return this.list[String(profileId)]?.tubeEdits?.[identity] || 0;
  }

  syncTubeList(profileId, identity, edit) {
    this._setList(profileId, identity, edit.add, edit.at, edit.seed);
  }

  _setList(profileId, identity, add, at, seed) {
    if (!identity) return false;
    const pkey = String(profileId);
    const ikey = String(identity);
    const ids = this.myListIds(pkey, 1000);
    const index = ids.indexOf(ikey);
    const changed = add !== (index >= 0);
    const tube = /^yt:[A-Za-z0-9_-]{11}$/.test(ikey);
    const current = Object.hasOwn(this.list, pkey) ? this.list[pkey] : null;
    if (tube) {
      const edits = current?.tubeEdits || {};
      const previous = edits[ikey] || 0;
      if (at != null && (at <= previous || (seed && previous > 0))) return false;
      edits[ikey] = at ?? Math.max(Date.now(), previous + 1);
      this.list[pkey] = { ids, tubeEdits: edits };
    } else if (!changed) {
      return false;
    }
    if (changed) {
      if (add) ids.unshift(ikey);
      else ids.splice(index, 1);
    }
    const edits = this.list[pkey]?.tubeEdits;
    if (edits) this.list[pkey] = { ids: ids.slice(0, 1000), tubeEdits: edits };
    else this.list[pkey] = ids.slice(0, 1000);
    this._markDirty('list');
    return changed;
  }

  /**
   * Rewind a title to "never started": the Resume button becomes Play again, the row tile's bar
   * empties, and a dismissed tile re-arms if it had been hidden. Watched time for the record is
   * zeroed too — starting over means the record starts over.
   */
  resetProgress(profileId, identity) {
    const pkey = String(profileId); const ikey = String(identity);
    const cur = (this.progress[pkey] || {})[ikey];
    if (!cur) return null;
    this.progress[pkey][ikey] = {
      positionMs: 0, watchedMs: 0, updatedAt: Date.now(), episode: cur.episode || null,
    };
    this._markDirty('progress');
    return this.progress[pkey][ikey];
  }

  // ---- profiles -----------------------------------------------------------------------------------

  /**
   * The seed list: hub/profiles.json if the household has one, otherwise hub/profiles.example.json.
   *
   * profiles.json holds real names, so it is not in the repo and deploy-hub.sh never rsyncs it — the
   * file lives only on the server that this household's TV points at. A fresh checkout therefore has
   * just the example (generic ids: adult1, kid1…), which is enough for the hub to boot and for the app
   * to be developed against. One log line says which of the two is in use, because "why is my profile
   * gone" is otherwise a confusing first boot.
   */
  seedProfiles() {
    const real = readJson(this.profilesSeedFile, null);
    const from = real ? this.profilesSeedFile : this.profilesExampleFile;
    const seed = real != null ? real : readJson(this.profilesExampleFile, []);
    if (!this._seedLogged) {
      this._seedLogged = true;
      if (real == null) {
        console.log(new Date().toISOString(), 'PROFILES',
          'no profiles.json next to the hub - using', path.basename(this.profilesExampleFile),
          '(generic ids). Copy it to profiles.json and put this household in it.');
      }
    }
    const list = Array.isArray(seed) ? seed : Array.isArray(seed && seed.profiles) ? seed.profiles : [];
    return { list, file: from };
  }

  /** Seed profiles from hub/profiles.json, with data/profiles.json able to override by id. */
  profiles() {
    if (this._profiles) return this._profiles;
    const list = this.seedProfiles().list;
    const override = readJson(this.profilesFile, []);
    const olist = Array.isArray(override) ? override : Array.isArray(override.profiles) ? override.profiles : [];
    const merged = new Map();
    for (const p of list) if (p && p.id) merged.set(String(p.id), p);
    for (const p of olist) if (p && p.id) merged.set(String(p.id), { ...merged.get(String(p.id)), ...p });
    // A record with no name and no band is not a person — it is an id nobody ever named, and painting it
    // gave the household two "?" avatars it had no way to remove. Keeping it here means a bad write from any
    // path (a test that shared a store, a hand-edited data file, an older build) degrades to a missing row
    // rather than a visible defect, and it is named once in the log so the cause is findable.
    const everyone = [...merged.values()];
    // Canonicalise the band before the ghost filter and before anyone reads a kind: a record that says
    // "Kids" is a child, not a stranger. A record with no kind at all stays kind-less and is filtered
    // out below, unchanged.
    for (const p of everyone) if (p && p.kind != null) p.kind = canonKind(p.kind);
    const real = everyone.filter((p) => p && p.name != null && String(p.name).trim() !== '' && p.kind != null);
    if (real.length !== everyone.length) {
      const ghosts = everyone.filter((p) => !real.includes(p)).map((p) => String(p && p.id));
      if (!this._warnedGhosts) {
        this._warnedGhosts = true;
        console.warn('profiles: ignored ' + ghosts.length + ' record(s) with no name and no band: ' + ghosts.join(', '));
      }
    }
    this._profiles = real;
    return this._profiles;
  }

  profileById(id) {
    return this.profiles().find((p) => String(p.id) === String(id)) || null;
  }

  profile(id) {
    return this.profileById(id) || this.profiles()[0] || { id: 'default', name: 'Default', kind: 'adult' };
  }

  reloadProfiles() {
    this._profiles = null;
    return this.profiles();
  }

  /**
   * Write the whole merged list. This is the only way a profile that came from the seed file can be
   * removed: `data/profiles.json` overrides the seed by id, so deleting a line there would leave the seed
   * putting it back on the next boot.
   */
  setProfiles(list) {
    this._snapshotProfiles();
    writeJsonAtomic(this.profilesFile, list);
    this._profiles = null;
    return list;
  }

  /**
   * Keep ten generations of the living profiles file under data/backups before any whole-list write.
   * A household's names, ages and bands exist in exactly one place on a box; when a rewrite went wrong
   * the cost was permanent. Ten rotated snapshots make that cost ten seconds instead.
   */
  _snapshotProfiles() {
    try {
      if (!fs.existsSync(this.profilesFile)) return;
      const dir = path.join(this.dataDir, 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.copyFileSync(this.profilesFile, path.join(dir, 'profiles-' + stamp + '.json'));
      const keep = fs.readdirSync(dir).filter((n) => /^profiles-\d{4}-\d{2}-\d{2}T/.test(n)).sort();
      for (const dead of keep.slice(0, Math.max(0, keep.length - 10))) {
        fs.unlinkSync(path.join(dir, dead));
      }
    } catch { /* a box without room for ten copies still keeps serving */ }
  }

  /**
   * Create a profile. Shape and defaults live here rather than in a screen, because a profile is a
   * statement about what this backend may show, not about what one client drew. The last profile in a
   * household cannot be removed: with no profile there is no home screen, and a box that boots to a blank
   * page is worse than a box that keeps one adult.
   */
  /**
   * A profile id is a handle, never a label. Slugifying the name put one household's names into every
   * data file on somebody else's box, and it meant that renaming a child orphaned that child's watch
   * history, because the history was filed under the old spelling. So ids are handed out as numbers, in
   * order, and the name stays free to change for the rest of the profile's life.
   */
  nextProfileId(list) {
    let top = 1000; // four digits and up, so an id never reads as an age, a year or a channel number
    for (const p of list || []) {
      const n = Number(String((p && p.id) || ''));
      if (Number.isFinite(n) && n >= top) top = Math.floor(n) + 1;
    }
    return String(top);
  }

  addProfile(spec = {}) {
    const name = String(spec.name || '').trim();
    if (!name) return { error: 'a profile needs a name' };
    const list = this.profiles();
    const id = String(spec.id || '').trim() || this.nextProfileId(list);
    if (list.some((x) => String(x.id) === id)) return { error: 'that profile already exists', id };
    const next = [...list, {
      id,
      name,
      kind: canonKind(spec.kind),
      pinRequired: Boolean(spec.pinRequired),
      ...(spec.age != null && Number.isFinite(Number(spec.age)) ? { age: Number(spec.age) } : {}),
      ...(Array.isArray(spec.languages) && spec.languages.length ? { languages: spec.languages } : {}),
      ...(String(spec.avatar || '').trim() ? { avatar: String(spec.avatar).trim().slice(0, 400) } : {}),
    }];
    this.setProfiles(next);
    return { profile: this.profile(id) };
  }

  removeProfile(id) {
    const list = this.profiles();
    if (list.length <= 1) return { error: 'the last profile cannot be removed' };
    const next = list.filter((x) => String(x.id) !== String(id));
    if (next.length === list.length) return { error: 'no such profile', id };
    this.setProfiles(next);
    return { removed: String(id) };
  }

  /**
   * Write a per-profile patch (prefs, rules, name…) into data/profiles.json, which is merged over
   * hub/profiles.json by id. This is how the app's Settings screen changes the hub's behaviour with
   * no code and no restart.
   *
   * An unknown id is refused, not invented. The old fallback here was `|| { id }`, which turned any
   * id anyone cared to name — a test fixture's id, a stale edit from a reinstall, a typo — into a new
   * household member written as bare `{id, prefs}` with no name and no band. Two of those stood on the
   * television's Who's-watching screen as nameless "?" avatars, invented by a test that never meant to
   * create anybody: `hub/test/_hub.mjs` seeds a temporary store, but the profile *store* still resolved
   * to the living `hub/data/profiles.json`, so the fixtures touched the real household. A patch is an
   * edit of a person who already exists; there is a profile editor for adding people, and a store that
   * invents them from scratch is how the two looked like a bug in the app rather than in the data.
   */
  patchProfile(id, patch) {
    if (!id) return null;
    const slist = this.seedProfiles().list;
    const current = readJson(this.profilesFile, []);
    const clist = Array.isArray(current) ? current : Array.isArray(current.profiles) ? current.profiles : [];
    const known = slist.find((p) => String(p.id) === String(id)) || clist.find((p) => String(p.id) === String(id));
    if (!known) {
      return { error: `no such profile: ${id}` };
    }
    const entry = clist.find((p) => String(p.id) === String(id)) || {};
    const next = { ...entry, id: known.id, ...patch };
    if (patch && patch.kind !== undefined) next.kind = canonKind(patch.kind);
    const out = clist.filter((p) => String(p.id) !== String(id));
    out.push(next);
    try {
      this._snapshotProfiles();
      writeJsonAtomic(this.profilesFile, out);
    } catch (e) {
      return { error: e.message };
    }
    this.reloadProfiles();
    return this.profile(id);
  }

  // ---- persistence --------------------------------------------------------------------------------

  _markDirty(what) {
    this._dirty.add(what);
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush();
    }, FLUSH_MS);
    if (this._timer.unref) this._timer.unref();
  }

  flush() {
    if (!this._dirty.size) return true;
    const what = new Set(this._dirty);
    this._dirty.clear();
    try {
      if (what.has('library')) writeJsonAtomic(this.libraryFile, this.library);
      if (what.has('progress')) writeJsonAtomic(this.progressFile, this.progress);
      if (what.has('list')) writeJsonAtomic(this.listFile, this.list);
      if (what.has('reactions')) writeJsonAtomic(this.reactionsFile, this.reactions);
      this.writes++;
      return true;
    } catch (e) {
      console.error(new Date().toISOString(), 'store flush failed:', e.message);
      for (const key of what) this._markDirty(key);
      return false;
    }
  }

  stats() {
    return {
      library: this.librarySize(),
      profiles: this.profiles().length,
      profilesSeed: path.basename(this.seedProfiles().file), // profiles.json, or the example on a fresh box
      progressProfiles: Object.keys(this.progress).length,
      writes: this.writes,
      dataDir: this.dataDir,
    };
  }
}

function create(root, options) {
  const store = new Store(root, options);
  const bye = () => {
    try {
      store.flush();
    } catch (e) {
      /* exit path */
    }
  };
  process.on('exit', bye);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      bye();
      process.exit(0);
    });
  }
  return store;
}

module.exports = { create, Store };
