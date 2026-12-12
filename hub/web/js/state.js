/**
 * js/state.js — what the interface remembers between screens.
 *
 * Deliberately small. The hub owns the library, progress and preferences; this module holds only the
 * session (who is watching, what was fetched, what focus was on a screen when you left it) plus a
 * cached copy of the hub's per-profile "My list" so buttons flip instantly and the page still works
 * when the hub is briefly away.
 */

import { api } from './api.js';

const LS = {
  profile: 'scenix.profile',
  list: 'scenix.list',
  kidsAck: 'scenix.kids.ack',
  unlock: 'scenix.unlock',
};

export const session = {
  profiles: [],
  profile: null,
  manifest: null,
  prefs: null,
  // What this hub can fill: `{ live, games }` from `/app/v1/caps`, or null until it answers. The nav bar's
  // two optional doors open on this, the same fact the television's bar reads.
  caps: null,
  home: null,            // last /app/v1/home payload, keyed by profile id
  homeKey: null,
  search: '',            // last query, so returning to search keeps your typing
  focusMemory: new Map(), // screen key -> the identity to put the ring back on
  returnMemory: new Map(), // route key -> where the ring stood when that screen was left
  myList: new Set(),
};

export function setProfiles(list) { session.profiles = Array.isArray(list) ? list : []; }

export function profileById(id) {
  return session.profiles.find((p) => String(p.id) === String(id)) || null;
}

export function isKids(profile = session.profile) {
  if (!profile) return false;
  return String(profile.kind || '').toLowerCase() === 'kids' || !!profile.isKids;
}

/**
 * Does this profile actually need a PIN right now?
 *
 * The hub answers with one honest boolean, `locked`. An older hub answers with `pinRequired` and `pinSet` and
 * expects the page to AND them, which is what the fallback does. The distinction matters: a profile whose PIN
 * was removed but whose requirement flag was left behind is not locked, and a pad demanding four digits that
 * nothing can check is a door with no handle.
 */
export function isLocked(profile) {
  if (!profile) return false;
  if (typeof profile.locked === 'boolean') return profile.locked;
  return !!profile.pinRequired && !!(profile.pinSet || profile.pin);
}

export function setProfile(p) {
  if (String(session.profile?.id || '') !== String(p?.id || '')) {
    session.prefs = null;
    session.home = null;
    session.homeKey = null;
  }
  session.profile = p || null;
  try { if (p) localStorage.setItem(LS.profile, p.id); } catch (e) { /* private mode */ }
}

export function lastProfileId() {
  try { return localStorage.getItem(LS.profile) || ''; } catch (e) { return ''; }
}

/* ---- The grace a pinned answer earns --------------------------------------
 * A phone browser evicts and restores tabs on its own, and the restored address is whatever history last
 * held — often the row of faces, because the gate writes that address there before asking. Remembering only
 * who was chosen cannot resume a pinned person: the reload lands locked and the row asks again, which reads
 * as the page refreshing itself. The stamp records that the PIN behind a person was answered moments ago,
 * so a reload resumes that person instead of asking again. Ten minutes survives an eviction cycle and an
 * interrupted watch; after it, the pad guards the profile again. Written and read behind the same walls as
 * the profile memory: a browser that refuses storage simply gets no grace. */
const UNLOCK_GRACE_MS = 10 * 60 * 1000;

export function markUnlock(id) {
  try { localStorage.setItem(LS.unlock, `${id}:${Date.now()}`); } catch (e) { /* private mode */ }
}

export function recentlyUnlocked(id) {
  try {
    const raw = localStorage.getItem(LS.unlock) || '';
    const at = String(raw).lastIndexOf(':');
    if (at <= 0) return false;
    if (String(raw.slice(0, at)) !== String(id)) return false;
    const ts = Number(raw.slice(at + 1));
    return Number.isFinite(ts) && Date.now() - ts < UNLOCK_GRACE_MS;
  } catch (e) { return false; }
}

export function adultProfilesExist() {
  return session.profiles.some((p) => !isKids(p));
}

export function profileAvatarClass(p, index) {
  if (isKids(p)) return 'grad-k';
  return `grad${(index % 4) + 1}`;
}

/* ---- My list: the hub's shelf (data/list.json), this page just renders it ----
 *
 * It used to be localStorage per browser — three screens, three different lists, and every one of
 * them wrong about the other two. The hub endpoint exists now, so local storage only serves as the
 * offline cache and the one-time seed: a list a person built in this browser before migration is
 * pushed up once instead of silently vanishing.
 */

function listKey(profile) { return `${LS.list}.${profile}`; }
let listRequest = 0;
const listWrites = new Map();

export function loadMyList() {
  const profile = session.profile ? session.profile.id : 'default';
  const key = listKey(profile);
  const request = ++listRequest;
  let seeded = false;
  try {
    const raw = localStorage.getItem(key);
    session.myList = new Set(raw ? JSON.parse(raw) : []);
    seeded = localStorage.getItem(key + '.synced') === '1';
  } catch (e) { session.myList = new Set(); }
  const local = session.myList;
  api.myList(profile).then(async (r) => {
    const hubIds = (r && Array.isArray(r.ids)) ? r.ids : [];
    if (request !== listRequest || session.myList !== local) return;
    const ids = new Set(hubIds);
    if (!seeded) {
      await Promise.all([...local].filter((id) => !ids.has(id)).map(async (id) => {
        if (isTubeClip(id)) {
          const result = await api.setTubeWatchLater(profile, id, true, true);
          if (!result.watchLater?.some((entry) => entry.identity === id)) return;
        } else {
          await api.setMyList(profile, id, true);
        }
        ids.add(id);
      }));
    }
    if (request !== listRequest || session.myList !== local) return;
    session.myList = ids;
    try {
      localStorage.setItem(key, JSON.stringify([...ids]));
      localStorage.setItem(key + '.synced', '1');
    } catch (e) { /* ignore */ }
    if (ids.size !== local.size || [...ids].some((id) => !local.has(id))) {
      window.dispatchEvent(new CustomEvent('mylist-changed'));
    }
  }).catch(() => { /* offline: the local cache is the list until the hub answers */ });
  return session.myList;
}

export function inMyList(identity) { return session.myList.has(identity); }

function isTubeClip(identity) { return /^yt:[A-Za-z0-9_-]{11}$/.test(identity); }

export function listName(identity) { return isTubeClip(identity) ? 'Watch Later' : 'My List'; }

export function listActionLabel(identity, saved = inMyList(identity)) {
  return `${saved ? 'Remove from' : 'Add to'} ${listName(identity)}`;
}

async function writeList(profile, identity, add) {
  if (!isTubeClip(identity)) return api.setMyList(profile, identity, add);
  const result = await api.setTubeWatchLater(profile, identity, add);
  if (!result.eligible?.includes(identity)
      || !!result.watchLater?.some((entry) => entry.identity === identity) !== add) {
    throw new Error('Watch Later was not updated');
  }
}

export function toggleMyList(identity, requested) {
  const profile = session.profile ? session.profile.id : 'default';
  const key = listKey(profile);
  const writes = `${key}:${identity}`;
  if (listWrites.has(writes)) return listWrites.get(writes);
  listRequest++;
  const ids = session.myList;
  const wasOn = ids.has(identity);
  const on = typeof requested === 'boolean' ? requested : !wasOn;
  // Optimistic: the button must flip this frame. The POST confirms; a failed POST flips back.
  if (on) ids.add(identity); else ids.delete(identity);
  const save = () => {
    if (session.myList === ids) {
      try { localStorage.setItem(key, JSON.stringify([...ids])); } catch (e) { /* ignore */ }
    }
  };
  save();
  const result = writeList(profile, identity, on).then(() => on, (error) => {
    if (wasOn) ids.add(identity); else ids.delete(identity);
    save();
    if (session.myList === ids) window.dispatchEvent(new CustomEvent('mylist-changed'));
    throw error;
  }).finally(() => listWrites.delete(writes));
  listWrites.set(writes, result);
  return result;
}

/* ---- trailer preview cache: one lookup per title per session, including the misses ---- */

export const trailerCache = new Map();   // identity -> {url, headers} | null
export const metaCache = new Map();      // identity -> item (so "More like this" is instant)

export function rememberMeta(item) {
  if (item && item.identity) metaCache.set(item.identity, item);
  return item;
}

/* ---- focus memory, so Back puts the ring where you left it ---- */

export function rememberFocus(screenKey, identity) {
  if (screenKey && identity) session.focusMemory.set(screenKey, identity);
}
export function focusMemoryFor(screenKey) { return session.focusMemory.get(screenKey) || null; }

/**
 * Where a viewer stood when they left a screen, kept for the way back. The control is named by
 * whatever stable handle it carries — a card's identity, a settings-style row's `ctl` tag, or failing
 * both its ordinal place among the screen's focus stops — plus anything the screen itself adds:
 * search remembers the word that was typed. Scroll needs no separate record: the focus engine
 * scrolls whatever holds the ring into view.
 */
export function rememberReturn(key, rec) { if (key && rec) session.returnMemory.set(key, rec); }
export function returnMemoryFor(key) { return session.returnMemory.get(key) || null; }

/* ---- native shell capabilities, feature-detected and never assumed ---- */

export function shell() {
  return (typeof window !== 'undefined' && window.Scenix) ? window.Scenix : null;
}
/**
 * The preferences this profile will actually be played with. The hub sends what the owner wrote
 * (`prefs`) beside what it means once household defaults fill the gaps (`effectivePrefs`); reading only
 * the first loses a profile that inherits its languages from the hub, whose empty list then reaches the
 * player and lets whatever the file's packager flagged decide the audio.
 */
export function effectivePrefs() {
  const p = session.profile;
  if (!p) return {};
  return p.effectivePrefs || p.prefs || {};
}

export function hasNativePlayer() { return !!shell(); }
export function shellDevice() {
  const s = shell();
  try { return s && typeof s.device === 'function' ? String(s.device()) : ''; } catch (e) { return ''; }
}
export function openExternal(url) {
  const s = shell();
  if (s && typeof s.openExternal === 'function') { try { s.openExternal(url); return true; } catch (e) { /* fall through */ } }
  return false;
}
