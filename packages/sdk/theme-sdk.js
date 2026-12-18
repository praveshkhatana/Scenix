/* ==========================================================================
   packages/sdk/theme-sdk.js - theme pack loading and applying. One module
   knows how a pack's token sections become CSS custom properties; the
   settings screen only picks a pack id and the ThemePort does the rest.

   Applying a pack:
   1. clears every property the previous pack wrote (tracked in a module Set),
      so no pack can leak into the next;
   2. sets data-theme on <html> to the pack id;
   3. writes the mapped token properties as inline custom properties on
      <html>, which override the stylesheet defaults;
   4. sets the legacy surface-mode attributes (data-hero, data-rows,
      data-card, data-focus, data-motion, data-detail) from tokens.pack.
    5. feeds the pack's features group to sdk/features.js and mirrors the
       resolved deciding-facts table onto <html> as data-fx-* (wave 8).

   Geometry invariant (U3): a pack repaints COLOUR and identity only. The
   space, radius, type, focus, anim and player sections are validated at
   load (T3) but deliberately never written: geometry, corner radii, the type
   scale and the choreography are owned by tokens.css and motion.css and are
   identical across all five packs. Packs whose fixtures carry different
   numbers in those sections are proof of the rule, not a licence to drift -
   the geometry eval in the proof run measures equal boxes under every pack.
   ========================================================================== */

import { setFeatureTokens, applyFlags } from './features.js';

/* camelCase pack key -> kebab CSS custom property. Explicit table: an
   unmapped key is exposed as --pack-<kebab> instead of being guessed. */
const COLOR_MAP = {
  bg: '--bg', surface: '--surface', surface2: '--surface2', surface3: '--surface3',
  line: '--line', border: '--border', lineStrong: '--mat-border',
  ink: '--ink', ink1: '--ink1', ink2: '--ink2', ink3: '--ink3',
  brand: '--brand', brandDeep: '--brand-deep', playerAccent: '--player-accent',
  match: '--match', kids: '--kids', kidsDeep: '--kids-deep',
  live: '--live', warn: '--warn',
  focusRing: '--focus-ring',
  track: '--track', chipBg: '--chip-bg', keyBg: '--key-bg',
  modalScrim: '--modal-scrim', panelScrim: '--panel-scrim',
  matBorder: '--mat-border', hdInk: '--hd-ink',
  numeralStroke: '--numeral-stroke', numeralFill: '--numeral-fill',
  numeralStrokeRed: '--numeral-stroke-red',
  scrim: '--modal-scrim', scrimInk: '--panel-scrim', scrimMid: '--scrim-mid',
  stageVeilTop: '--stage-veil-top', stageVeilMid: '--stage-veil-mid', stageVeilBottom: '--stage-veil-bottom',
  glassSurface: '--glass-surface', glassLine: '--glass-line',
  btnGrey: '--btn-grey', surfHover: '--surf-hover', key: '--key-ink',
  navIdle: '--nav-idle', panelRow: '--panel-row', panelValue: '--panel-value',
  listFill: '--list-fill', listStroke: '--list-stroke',
};

/** Properties written by the last apply(), so the next apply can clear them. */
const applied = new Set();

/* T3 (V2-KNOWN-ISSUES): pack integrity is checked at load, never assumed.
   validatePack is pure - no DOM - so a unit run can exercise it headless. */
const PACK_SECTIONS = ['color', 'space', 'radius', 'type', 'focus', 'anim', 'player', 'pack'];

/**
 * @param {object} pack parsed pack JSON
 * @returns {{ok: boolean, errors: string[]}}
 */
export function validatePack(pack) {
  const errors = [];
  if (!pack || typeof pack !== 'object' || Array.isArray(pack)) {
    return { ok: false, errors: ['pack is not an object'] };
  }
  if (typeof pack.id !== 'string' || !pack.id) errors.push('pack.id must be a non-empty string');
  if (typeof pack.name !== 'string' || !pack.name) errors.push('pack.name must be a non-empty string');
  const tokens = pack.tokens;
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) {
    errors.push('pack.tokens must be an object');
    return { ok: errors.length === 0, errors };
  }
  for (const section of PACK_SECTIONS) {
    if (section in tokens && (typeof tokens[section] !== 'object' || tokens[section] === null)) {
      errors.push(`tokens.${section} must be an object`);
    }
  }
  const color = tokens.color || {};
  for (const [key, value] of Object.entries(color)) {
    if (typeof value !== 'string' || !value) errors.push(`tokens.color.${key} must be a non-empty string`);
  }
  for (const section of ['space', 'radius', 'type']) {
    const sec = tokens[section] || {};
    for (const [key, value] of Object.entries(sec)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push(`tokens.${section}.${key} must be a finite number`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function kebab(key) {
  return key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function writeVar(name, value) {
  document.documentElement.style.setProperty(name, value);
  applied.add(name);
}

function clearPrevious() {
  for (const name of applied) {
    document.documentElement.style.removeProperty(name);
  }
  applied.clear();
}

/**
 * Map one pack's tokens onto the document. Pure side effect on <html>; the
 * caller (ThemePort.apply) decides when this runs.
 * @param {object} pack the parsed pack JSON
 */
export function applyPackTokens(pack) {
  clearPrevious();
  const root = document.documentElement;
  const tokens = pack.tokens || {};

  root.dataset.theme = pack.id;

  const color = tokens.color || {};
  for (const [key, value] of Object.entries(color)) {
    const name = COLOR_MAP[key] || `--pack-${kebab(key)}`;
    writeVar(name, String(value));
  }

  const packMeta = tokens.pack || {};
  // Surface modes: the legacy attribute names, kept so packs.css-style rules
  // and any future sheet can hang mode-specific looks off them.
  if (packMeta.hero) root.dataset.hero = packMeta.hero;
  if (packMeta.rows) root.dataset.rows = packMeta.rows;
  if (packMeta.card) root.dataset.card = packMeta.card;
  if (packMeta.focus) root.dataset.focus = packMeta.focus;
  if (packMeta.motion) root.dataset.motion = packMeta.motion;
  if (packMeta.detail) root.dataset.detail = packMeta.detail;
  if (packMeta.focusColor) writeVar('--focus-ring', String(packMeta.focusColor));
  if (packMeta.name) root.dataset.packName = packMeta.name;

  /* Wave 8 parity block: the pack's features group decides which deciding
     facts surfaces draw; ON unless the pack says off. Mirrored onto <html>
     as data-fx-* so CSS follows the same decision. */
  setFeatureTokens(tokens.features || {});
  applyFlags();

  return { id: pack.id, name: pack.name, pack: packMeta.name || pack.name };
}

/**
 * Build the ThemePort implementation. `themes` is the list of pack
 * descriptors the shell knows about: [{id, url}].
 */
export function createThemeSdk(themes) {
  /** @type {Map<string, object>} parsed pack cache */
  const cache = new Map();

  async function fetchPack(id) {
    if (cache.has(id)) return cache.get(id);
    const theme = themes.find((t) => t.id === id);
    if (!theme) throw new Error(`theme-sdk: unknown pack "${id}"`);
    const res = await fetch(theme.url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`theme-sdk: could not load pack "${id}" (${res.status})`);
    const pack = await res.json();
    cache.set(id, pack);
    return pack;
  }

  return {
    async list() {
      const out = [];
      for (const t of themes) {
        try {
          const pack = await fetchPack(t.id);
          const check = validatePack(pack);
          if (!check.ok) {
            console.warn(`[theme-sdk] pack "${t.id}" failed validation and is skipped: ${check.errors.join('; ')}`);
            continue;
          }
          out.push({ id: pack.id, name: pack.name, pack: (pack.tokens.pack && pack.tokens.pack.name) || pack.name });
        } catch {
          /* a broken pack is skipped, not fatal */
        }
      }
      return out;
    },

    async get(packId) {
      return fetchPack(packId);
    },

    async apply(packId) {
      const pack = await fetchPack(packId);
      const check = validatePack(pack);
      if (!check.ok) {
        /* T3: a bad pack is refused with an honest log line; the current
           surface stays up rather than painting wrong colors. */
        console.warn(`[theme-sdk] pack "${packId}" failed validation and was refused: ${check.errors.join('; ')} - keeping the current surface`);
        return { ok: false, id: packId, errors: check.errors };
      }
      return { ok: true, ...applyPackTokens(pack) };
    },

    onPackChange(cb) {
      /* the shell calls apply() itself and then invokes listeners; kept as
         a seam so a future hub-driven theme push has a home */
      return () => {};
    },
  };
}

export default createThemeSdk;