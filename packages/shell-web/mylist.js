/* ==========================================================================
   packages/shell-web/mylist.js - My list persistence + the card's save star.

   Wave 10: one shared module. Browse stars a title, the my list screen removes
   it, and both read the same ids. r331: the ids are per profile - the active
   face comes from profile-store.js (the single owner of who is on screen),
   every face gets its own key under scenix.mylist.v2., and the pre-r331
   device-wide row is adopted once by whoever is on screen at upgrade time.
   Private mode or a quota error never throws: the session keeps the list in
   memory instead.
   The star is a drawn stroke SVG (never a glyph) and lives on the card host
   as a sibling of .sc-card__art, so the focal morph - which migrates the art
   node - never carries it. Its click and Enter/Space keydown stop propagation,
   so the card's delegated activation and morph capture never fire from it.
   ========================================================================== */

import { activeProfileId } from './profile-store.js';

const LEGACY_KEY = 'scenix.mylist';
const SCOPE_PREFIX = 'scenix.mylist.v2.';
const memoryMap = new Map();

function store() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function scopeKey(id) {
  return `${SCOPE_PREFIX}${id || '_none'}`;
}

/* r331 migration: pre-r331 the household held ONE device-wide list. The first
   scoped read adopts that row for whoever is on screen at upgrade time and
   drops the legacy key; a read with no active face leaves the legacy row
   untouched so the copy waits for a real owner instead of landing nowhere. */
function adoptLegacy(s, key) {
  let raw;
  try {
    raw = s.getItem(LEGACY_KEY);
  } catch {
    return null;
  }
  if (raw == null) return null;
  let arr = null;
  try {
    arr = JSON.parse(raw);
  } catch {
    arr = null;
  }
  const ids = Array.isArray(arr) ? arr.filter((x) => typeof x === 'string') : [];
  try {
    s.setItem(key, JSON.stringify(ids));
    s.removeItem(LEGACY_KEY);
  } catch {
    /* private mode: the adopted copy lives in memory only */
  }
  return ids;
}

export function readIds() {
  const id = activeProfileId();
  const s = store();
  if (s) {
    try {
      const key = scopeKey(id);
      let raw = s.getItem(key);
      if (raw == null && id) {
        const adopted = adoptLegacy(s, key);
        if (adopted) return [...adopted];
      }
      const arr = raw ? JSON.parse(raw) : [];
      if (Array.isArray(arr)) return arr.filter((x) => typeof x === 'string');
    } catch {
      /* corrupt storage reads as an empty list, not a crash */
    }
  }
  const mem = memoryMap.get(id || '_none');
  return mem ? [...mem] : [];
}

function writeIds(ids) {
  const id = activeProfileId();
  memoryMap.set(id || '_none', [...ids]);
  const s = store();
  if (!s) return;
  try {
    s.setItem(scopeKey(id), JSON.stringify(ids));
  } catch {
    /* private mode: the memory copy stands in for this session */
  }
}

export function isMyList(id) {
  return readIds().includes(id);
}

/** Flip an id; returns the new saved state. */
export function toggleMyList(id) {
  const ids = readIds();
  const at = ids.indexOf(id);
  let saved;
  if (at >= 0) {
    ids.splice(at, 1);
    saved = false;
  } else {
    ids.push(id);
    saved = true;
  }
  writeIds(ids);
  return saved;
}

export const LIST_NAME = 'My list';

export function listActionLabel(saved) {
  return saved ? `Remove from ${LIST_NAME}` : `Save to ${LIST_NAME}`;
}

/* The drawn star path, shared with the nav icon in app.js. */
export const STAR_PATH = 'M12 3.6l2.5 5.2 5.7.8-4.1 4 1 5.6-5.1-2.7-5.1 2.7 1-5.6-4.1-4 5.7-.8z';

/**
 * The save toggle that rides every card: a small button pinned to the card's
 * top-right corner. aria-pressed carries the saved state; the label says what
 * the next tap does. onToggle(saved, item) fires after the write.
 */
export function makeSaveToggle(item, onToggle) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'sc-card__save';
  b.dataset.id = item.id;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', STAR_PATH);
  svg.append(path);
  const sync = (saved) => {
    b.setAttribute('aria-pressed', saved ? 'true' : 'false');
    b.setAttribute('aria-label', listActionLabel(saved));
    b.title = listActionLabel(saved);
  };
  sync(isMyList(item.id));
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    const saved = toggleMyList(item.id);
    sync(saved);
    if (onToggle) onToggle(saved, item);
  });
  b.addEventListener('keydown', (e) => {
    /* Enter/Space belong to the star, not to the card behind it */
    if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
  });
  b.append(svg);
  return b;
}
