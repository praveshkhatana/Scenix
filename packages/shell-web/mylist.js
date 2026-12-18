/* ==========================================================================
   packages/shell-web/mylist.js - My list persistence + the card's save star.

   Wave 10: one key in localStorage, one shared module. Browse stars a title,
   the my list screen removes it, and both read the same ids. Private mode or
   a quota error never throws: the session keeps the list in memory instead.
   The star is a drawn stroke SVG (never a glyph) and lives on the card host
   as a sibling of .sc-card__art, so the focal morph - which migrates the art
   node - never carries it. Its click and Enter/Space keydown stop propagation,
   so the card's delegated activation and morph capture never fire from it.
   ========================================================================== */

const KEY = 'scenix.mylist';
let memoryIds = null;

function store() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readIds() {
  const s = store();
  if (s) {
    try {
      const raw = s.getItem(KEY);
      const arr = raw ? JSON.parse(raw) : [];
      if (Array.isArray(arr)) return arr.filter((x) => typeof x === 'string');
    } catch {
      /* corrupt storage reads as an empty list, not a crash */
    }
  }
  return memoryIds ? [...memoryIds] : [];
}

function writeIds(ids) {
  memoryIds = [...ids];
  const s = store();
  if (!s) return;
  try {
    s.setItem(KEY, JSON.stringify(ids));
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