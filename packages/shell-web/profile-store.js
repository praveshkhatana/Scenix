/* ==========================================================================
   packages/shell-web/profile-store.js - the ONE owner of durable profiles.

   r298: profiles were previously fixture-only; edits vanished on reload. This
   module names the concept once: localStorage holds rows under scenix.profiles.v1
   ; the factory seeds lazily from fixture data when absent. Screens and mock-
   source delegate here via opts.persist so nothing else invents persistence.
   r331 extends that ownership to the active-face key scenix.profile: which
   profile is on screen right now is one concept, exported below as three
   names so no call site invents its own read/write of the key again.
   ========================================================================== */

import { validPin, MIN_PIN_LEN, MAX_PIN_LEN } from '../core/pin-rule.js';

const KEY = 'scenix.profiles.v1';

/** Read stored rows or return null if not present / corrupt. Silent degrade. */
function readStored() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.map((p) => ({ ...p, languages: [...(p.languages || [])] }));
  } catch {
    return null;
  }
}

/** Write rows back as JSON. Private mode degrades silently. */
function writeStored(rows) {
  try {
    localStorage.setItem(KEY, JSON.stringify(rows));
  } catch {
    /* private mode: session-only */
  }
}

/* r331: the ACTIVE-FACE lane. Before this block four call sites touched
   localStorage['scenix.profile'] themselves - app boot, the gate wall, the
   manage screen's removal and Settings' switch button. They now defer to
   these three names; nothing outside this module touches the key. */
const ACTIVE_KEY = 'scenix.profile';

export function activeProfileId() {
  try {
    return localStorage.getItem(ACTIVE_KEY) || '';
  } catch {
    return '';
  }
}

export function setActiveProfile(id) {
  try {
    localStorage.setItem(ACTIVE_KEY, id);
  } catch {
    /* private mode: session-only */
  }
}

export function clearActiveProfile() {
  try {
    localStorage.removeItem(ACTIVE_KEY);
  } catch {
    /* private mode: nothing to drop */
  }
}

export function createProfileStore(seedFactory) {
  let rows = readStored();
  
  /* Lazy seed: first access after a fresh browser creates fixture rows once, then persists them. */
  function ensureSeeded() {
    if (!rows) {
      rows = seedFactory().map((p) => ({ ...p, languages: [...(p.languages || ['en'])] }));
      writeStored(rows);
    }
    return rows;
  }

  return {
    list() {
      return ensureSeeded().map((p) => ({ ...p, languages: [...p.languages] }));
    },

    get(id) {
      const r = ensureSeeded().find((x) => x.id === id);
      return r ? { ...r, languages: [...r.languages] } : null;
    },

    patch(id, patch) {
      const arr = ensureSeeded();
      const i = arr.findIndex((x) => x.id === id);
      if (i < 0) return { ok: false, error: 'unknown-profile' };
      
      const p = arr[i];
      if (patch.name != null && String(patch.name).trim()) p.name = String(patch.name).trim();
      if (patch.kids != null) p.kids = !!patch.kids;
      if (patch.swatch) p.swatch = patch.swatch;
      if (Array.isArray(patch.languages)) {
        const kept = patch.languages.filter((l) => l === 'en' || l === 'hi');
        if (kept.length) p.languages = kept;
      }
      /* r301: playback preferences (qualityCap, maxSizeGB, maxBitrateMbps...) ride the profile
         lane. Merged key-by-key, never replaced wholesale: a settings screen that writes one cap
         must not erase the others. core/prefs.js resolve() owns what the merged object MEANS;
         this store owns only that it survives a reload. */
      if (patch.prefs && typeof patch.prefs === 'object') {
        p.prefs = { ...(p.prefs || {}), ...patch.prefs };
      }
      
      writeStored(arr);
      return { ok: true, profile: { ...p, languages: [...p.languages] } };
    },

    setPin(id, pin) {
      const s = String(pin == null ? '' : pin);
      
      const arr = ensureSeeded();
      const i = arr.findIndex((x) => x.id === id);
      if (i < 0) return { ok: false, error: 'unknown-profile' };
      
      const p = arr[i];
      if (!validPin(s)) return { ok: false, error: `A PIN is ${MIN_PIN_LEN} to ${MAX_PIN_LEN} digits.` };
      
      p.pin = s;
      p.pinSet = true;
      writeStored(arr);
      return { ok: true, profile: { ...p, languages: [...p.languages] } };
    },

    verifyPin(id, pin) {
      const arr = ensureSeeded();
      const p = arr.find((x) => x.id === id);
      if (!p || !p.pinSet) return false;
      return String(pin) === String(p.pin);
    },

    add(input) {
      const arr = ensureSeeded();
      const name = String((input && input.name) || '').trim();
      if (!name) return { ok: false, error: 'A name is required - the gate shows it.' };
      if (arr.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
        return { ok: false, error: `A profile named "${name}" already exists.` };
      }
      
      const p = {
        id: `p-new-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        name,
        swatch: (input && input.swatch) || '#7aa7ff',
        kids: !!(input && input.kids),
        languages: Array.isArray(input && input.languages) && input.languages.length ? input.languages.slice() : ['en'],
        pinSet: false,
        pin: null,
      };
      
      arr.push(p);
      writeStored(arr);
      return { ok: true, profile: { ...p, languages: [...p.languages] } };
    },

    remove(id) {
      const arr = ensureSeeded();
      const i = arr.findIndex((x) => x.id === id);
      if (i < 0) return { ok: false, error: 'unknown-profile' };
      arr.splice(i, 1);
      writeStored(arr);
      return { ok: true };
    },
  };
}
