'use strict';
/*
 * rules/language_allowlist.js — the HARD language rule.
 *
 * An item whose `languages` are known and none of which are in the allow-list is dropped. An item
 * whose languages are unknown (a live feed iptv-org lists no language for, a YouTube upload) is kept:
 * unknown is not the same as wrong, and dropping everything we cannot classify would empty the
 * shelves.
 *
 * The list is the hub's own setting — `settings.languages`, chosen by the owner, empty meaning no filter
 * at all. It ships empty because three languages are one household's policy and not a product's: a build
 * that preselects them hides most of the catalogue from a stranger and never tells them.
 *
 * Per profile, profiles.json may override it:
 *   "rules": { "language-allowlist": { "allow": ["eng"] } }
 * and LANGS (env, install-time seeding only) pre-fills the setting on a hub that has none.
 */
const settings = require('../core/settings');

/**
 * Tokens that mean "no language" rather than naming one. "n/a" is three characters that are not three
 * letters, so it once passed the ISO-639-3 shape test and became a language claim — and a claim is
 * counted, so one unknown token turned a one-word claim into a two-word contradiction and the title was
 * dropped. Unknown is not the same as wrong, and that rule is this rule's whole purpose.
 */
const LANG_PLACEHOLDERS = new Set([
  'n/a', 'na', 'none', 'null', 'nil', 'unknown', 'unk', 'undefined', '-', '--', '?', 'x',
  'und', 'mis', 'zxx', 'qaa', 'mul',
]);

/** A language claim that actually names a language. Placeholders and blanks are not claims. */
function realClaims(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((l) => typeof l === 'string' && l && !LANG_PLACEHOLDERS.has(l.trim().toLowerCase()));
}

/**
 * The languages a title's copies state. Sources carry their languages under `_langs` (the field the
 * addons write) and older tiles carry `languages` / `language`; the rule has to read all of them, or the
 * evidence it asks for is invisible and every multi-word title gets dropped no matter what is in the
 * folder. Reading a field nobody writes is how this rule contradicted its own shelf.
 */
function fileClaims(item) {
  return (item.sources || []).flatMap((s) => [
    ...realClaims(Array.isArray(s._langs) ? s._langs : []),
    ...realClaims(Array.isArray(s.languages) ? s.languages : []),
    ...realClaims(s.language ? [s.language] : []),
  ]);
}

/** Read when the rule runs, not when the file loads: a settings change lands on the next request. */
function allowFor(ctx) {
  const r = ctx.profile && ctx.profile.rules && ctx.profile.rules['language-allowlist'];
  if (r && Array.isArray(r.allow)) return r.allow;
  if (ctx.profile && Array.isArray(ctx.profile.languages)) return ctx.profile.languages;
  return settings.languages();
}

module.exports = {
  id: 'language-allowlist',
  order: 10,

  async apply(item, ctx) {
    const allow = allowFor(ctx);
    if (!allow.length) return item; // filter switched off
    // The tile's claim, with the placeholders removed: a claim is a word that names a language, and an
    // addon answering "n/a" has said it does not know, not that the title speaks something else.
    const langs = realClaims(item.languages);
    if (!langs.length) return item; // unknown language: not classifiable
    if (langs.some((l) => allow.includes(l))) return item;
    // An addon's one-word "language" field is a claim about a title; the copies are evidence about what
    // can actually be watched. Cinemeta has been seen calling The Dark Knight Dutch. Before a title
    // disappears from the shelf entirely, ask the files: if a copy states a language this profile
    // allows, the viewer can watch it, and hiding the title would be the hub contradicting its own shelf.
    const fromFiles = fileClaims(item);
    if (fromFiles.some((l) => allow.includes(l))) return item;
    // Deleting a title is the loudest thing a rule can do, so it needs more than one addon's single
    // word: the files have to say the same thing, or the title has to name several languages and none
    // of them be allowed. A one-word claim with nothing behind it is left on the shelf and logged —
    // "this title has no copy right now" is an honest answer, "this profile can't watch it" based on a
    // bad metadata word is not.
    if (langs.length === 1 && !fromFiles.length) {
      item._langUncorroborated = true;
      return item;
    }
    item._langDroppedBecause = { claimed: langs, files: fromFiles, allowed: allow };
    return null;
  },
};
