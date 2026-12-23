/* ==========================================================================
   packages/sdk/features.js - the deciding-facts parity block (wave 8).

   Port of the p81 hub's js/features.js rule, carried over unchanged:
   every feature is ON unless a pack turns it OFF. A renderer that reads a
   token and draws nothing when the token is absent lost facts silently -
   a pack that simply did not mention a fact lost it, and a pack that
   mentioned it in a slightly different shape lost it too. A theme that
   wants a fact hidden must say so; a theme that says nothing gets the same
   interface every other theme gets.

   The token source is fed by theme-sdk on every pack apply (setFeatureTokens);
   before any pack lands, defaults answer ON. The resolved table mirrors onto
   <html> as data-fx-* attributes so CSS follows the same decision rather
   than holding a second copy, and diagnostics() lets a parity harness prove
   that any OFF flag was switched off on purpose.
   ========================================================================== */

/* The surface vocabulary. Names are camelCase to match the token property
   names a pack's features group would declare; the same list p81 declares. */
export const FEATURES = [
  // Hero billboard.
  'heroTrailer', 'heroRate', 'heroCast', 'heroRating', 'heroPreview',
  // Shelf tiles.
  'cardTrailer', 'cardRate', 'cardCast', 'cardRating', 'cardMatch', 'cardPreview',
  // The title page.
  'detailTrailer', 'detailRate', 'detailCast', 'detailRating', 'detailEpisodes',
];

const ON = new Set([true, 1, '1', 'on', 'On', 'ON', 'true', 'yes']);
const OFF = new Set([false, 0, '0', 'off', 'Off', 'OFF', 'false', 'no', 'none']);

/** The applied pack's features group; empty until a pack applies. */
let tokenSource = {};
const warned = new Set();
const cache = new Map();

/** theme-sdk feeds the applied pack's features group here on every apply. */
export function setFeatureTokens(tokens) {
  tokenSource = tokens && typeof tokens === 'object' ? tokens : {};
  cache.clear();
}

/** Resolve one flag: its value and where that value came from. */
export function resolve(name) {
  const raw = tokenSource[name];
  if (raw !== undefined) {
    if (ON.has(raw)) return { on: true, source: 'pack' };
    if (OFF.has(raw)) return { on: false, source: 'pack' };
    if (!warned.has(name)) {
      warned.add(name);
      console.warn(`scenix theme: features.${name} is "${raw}", which is neither on nor off - showing it. ` +
        'Write true or false in the pack to hide a feature deliberately.');
    }
    return { on: true, source: 'invalid-value-defaulted-on' };
  }
  // Nothing said anything. That has never meant "hide it".
  return { on: true, source: 'default' };
}

/** Is this feature shown on this shell with this pack? */
export function feature(name) {
  if (!cache.has(name)) cache.set(name, resolve(name));
  return cache.get(name).on;
}

/** The resolved table, for the console, for CSS hooks, and for a parity harness. */
export function diagnostics() {
  const out = {};
  for (const name of FEATURES) {
    const r = resolve(name);
    cache.set(name, r);
    out[name] = r;
  }
  return out;
}

/** Mirror the decision onto the document so sheets can react without a
    second rule set. */
export function applyFlags(rootEl = document.documentElement) {
  const table = diagnostics();
  for (const [name, r] of Object.entries(table)) {
    rootEl.setAttribute(`data-fx-${name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()}`, r.on ? '1' : '0');
  }
  return table;
}

export default { FEATURES, setFeatureTokens, resolve, feature, diagnostics, applyFlags };
