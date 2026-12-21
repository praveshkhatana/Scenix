/**
 * js/features.js — which deciding facts a surface must show, decided in one place.
 *
 * The complaint this file exists to answer: "some themes are missing trailer, cast, like/dislike" on the
 * title and detail screens. Those were never decisions anybody made. Each renderer read a token and drew
 * nothing when the token was absent, so a pack that simply did not mention a fact lost it silently, and a
 * pack that mentioned it in a slightly different shape lost it too. A theme that wants a fact hidden must
 * now say so; a theme that says nothing gets the same interface every other theme gets.
 *
 * So the rule is: **every feature is ON unless the pack turns it off**, and a value that is neither an
 * obvious on nor an obvious off is reported on the console instead of quietly dropping an element. The
 * resolved state of each flag is mirrored onto `<html>` as `data-fx-*` so CSS can follow the same decision
 * rather than holding a second copy of it, and `diagnostics()` lets the parity harness
 * (scripts/check-web-parity.mjs) prove that any OFF flag was switched off on purpose.
 */

import { token } from '/ui/js/theme.js';

/* The surface vocabulary. Names are camelCase to match the token property names in
   theme-kit/schema/theme.schema.json, where this same list is declared. */
export const FEATURES = [
  // Hero billboard.
  'heroTrailer', 'heroRate', 'heroCast', 'heroRating', 'heroPreview',
  // Shelf tiles.
  'cardTrailer', 'cardRate', 'cardCast', 'cardRating', 'cardMatch', 'cardPreview', 'cardOverview',
  // The title page.
  'detailTrailer', 'detailRate', 'detailCast', 'detailRating',
];

/**
 * Older packs never had a `features` group; they steered the same behaviour through two other token
 * groups. Those spellings keep working, but they are read as what they always were — an explicit choice
 * about one feature — and never as "unset means hide".
 */
const LEGACY = {
  heroPreview: () => ({ group: 'preview', key: 'enabled' }),
  cardPreview: () => ({ group: 'preview', key: 'enabled' }),
  cardRating: () => ({ group: 'cards', key: 'railBadge', when: (v) => String(v).toLowerCase() === 'match' ? false : null }),
  cardMatch: () => ({ group: 'cards', key: 'railBadge', when: (v) => String(v).toLowerCase() === 'rating' ? false : null }),
};

const ON = new Set([true, 1, '1', 'on', 'On', 'ON', 'true', 'yes']);
const OFF = new Set([false, 0, '0', 'off', 'Off', 'OFF', 'false', 'no', 'none']);

const warned = new Set();

/** Resolve one flag: its value and where that value came from. */
export function resolve(name) {
  const raw = token('features', name, undefined);
  if (raw !== undefined) {
    if (ON.has(raw)) return { on: true, source: 'pack' };
    if (OFF.has(raw)) return { on: false, source: 'pack' };
    if (!warned.has(name)) {
      warned.add(name);
      console.warn(`scenix theme: features.${name} is "${raw}", which is neither on nor off — showing it. ` +
        'Write true or false in the pack to hide a feature deliberately.');
    }
    return { on: true, source: 'invalid-value-defaulted-on' };
  }
  const legacy = LEGACY[name];
  if (legacy) {
    const spec = legacy();
    const value = token(spec.group, spec.key, undefined);
    if (value !== undefined) {
      if (spec.when) {
        const decided = spec.when(value);
        if (decided !== null) return { on: decided, source: `legacy:${spec.group}.${spec.key}` };
      } else if (ON.has(value)) return { on: true, source: `legacy:${spec.group}.${spec.key}` };
      else if (OFF.has(value)) return { on: false, source: `legacy:${spec.group}.${spec.key}` };
    }
  }
  // Nothing said anything. That has never meant "hide it".
  return { on: true, source: 'default' };
}

const cache = new Map();

/** Is this feature shown on this hub with this pack? */
export function feature(name) {
  if (!cache.has(name)) cache.set(name, resolve(name));
  return cache.get(name).on;
}

/** The resolved table, for the console, for CSS hooks, and for the parity harness. */
export function diagnostics() {
  const out = {};
  for (const name of FEATURES) {
    const r = resolve(name);
    cache.set(name, r);
    out[name] = r;
  }
  return out;
}

/** Mirror the decision onto the document so packs.css/screens.css can react without a second rule set. */
export function applyFlags(rootEl = document.documentElement) {
  const table = diagnostics();
  for (const [name, r] of Object.entries(table)) {
    rootEl.setAttribute(`data-fx-${name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()}`, r.on ? '1' : '0');
  }
  return table;
}
