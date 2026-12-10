'use strict';
/*
 * core/ranking.js — a data-driven boost that makes a household's preferred audio language
 * and region surface first on every ranked surface, without replacing everything else.
 *
 * The loudest complaint this hub heard is "sab Hollywood wala jyada hai, Bollywood/Hindi
 * gayab/invisible hai". The fix is not a hardcoded title list and not a second preference
 * store: the profile already carries `audioLanguages` (resolved by core/prefs.js) and
 * the request already carries an Accept-Language header. This module reads those two
 * signals and returns a ranking boost for any item.
 *
 * The boost is additive, not multiplicative: it lifts Hindi/regional items above the
 * noise floor without pushing every non-matching item off the shelf. A user who prefers
 * Hindi still sees English content — they just see Hindi content first.
 *
 * Indian-origin detection is deliberately generous: a title is Indian if its `country`
 * field names India, OR if any of its `languages` codes belong to the Indian language
 * family (Hindi, Punjabi, Tamil, Telugu, Kannada, Malayalam, Marathi, Gujarati, Bengali,
 * Odia, Assamese). Either signal is sufficient.
 */

const { langOf } = require('./media');

/** ISO-639-2 codes for languages spoken in India (same set as rows/regional.js). */
const INDIA_LANGUAGES = new Set([
  'hin', 'pan', 'ben', 'tam', 'tel', 'kan', 'mal', 'mar', 'guj', 'ori', 'asm',
]);

/** Country aliases that mean India in various metadata formats. */
const INDIA_COUNTRY_TAGS = new Set(['india', 'in', 'bharat']);

/**
 * Does this item originate from India?
 *
 * Checks the `country` field against known India spellings, and also checks
 * whether any of the item's language codes belong to the Indian language family.
 * Either signal is sufficient — a Hindi-language title is Indian content even if
 * its `country` field is missing or says something else.
 */
function isIndianOrigin(item) {
  if (!item) return false;

  // Signal 1: country field
  const country = String(item.country || '').toLowerCase().split(/[,;|/]/);
  for (const tag of country) {
    if (INDIA_COUNTRY_TAGS.has(tag.trim())) return true;
  }

  // Signal 2: Indian language family
  const langs = Array.isArray(item.languages) ? item.languages : [];
  for (const code of langs) {
    if (INDIA_LANGUAGES.has(langOf(code))) return true;
  }

  return false;
}

/**
 * Compute a preference boost score for one item against the profile's audio-language
 * preferences.
 *
 * The score is designed to be additive against a base ranking (hash, rating, relevance).
 * Scale: 0–100, where:
 *   - 0   = no preference signal, or item does not match any preferred language
 *   - 30  = item matches a secondary/fallback language on the profile's list
 *   - 60  = item matches the FIRST preferred audio language (the primary ask)
 *   - 40  = item originates from India (region signal, independent of language match)
 *   - Up to 100 = combination of strong language match AND Indian origin
 *
 * The boost is intentionally modest relative to typical ranking scores so that
 * genuinely popular content can still compete, but Hindi/regional content with a
 * reasonable baseline score reliably surfaces ahead of equivalent non-matching items.
 *
 * @param {object} item  The catalog item to score.
 * @param {object} ctx   The request context (needs `prefs.audioLanguages`).
 * @returns {number}     Boost score in [0, 100].
 */
/**
 * Pull the strongest language a request advertises from an Accept-Language header
 * ("hi-IN,hi;q=0.9,en;q=0.8" -> "hi"). Used ONLY as a region fallback when the household
 * has not set an explicit audio-language preference, so a Hindi or other regional device
 * still surfaces local content first without any configuration. Returns '' when there is
 * nothing usable, leaving the caller neutral (no boost) rather than guessing.
 */
function primaryLanguageFromHeader(header) {
  if (!header || typeof header !== 'string') return '';
  const first = String(header).split(',')[0].split(';')[0].trim();
  if (!first) return '';
  const lang = first.split(/[-_]/)[0].toLowerCase();
  return lang.length >= 2 ? lang : '';
}

/**
 * Compute a preference boost score for one item against the profile's audio-language
 * preferences. When the profile sets no explicit audioLanguages, this falls back to the
 * request's Accept-Language region (see primaryLanguageFromHeader) so a regional device
 * ranks local content first out of the box; the inferred signal is scored below a
 * deliberate choice. The boost stays additive against a base ranking (hash, rating,
 * relevance) so genuinely popular content can still compete.
 *
 * @param {object} item  The catalog item to score.
 * @param {object} ctx   The request context (`prefs.audioLanguages`, optional `languageHeader`).
 * @returns {number}     Boost score in [0, 100].
 */
function boostFor(item, ctx) {
  if (!item || !ctx) return 0;

  const prefs = ctx.prefs || {};
  let audioLangs = Array.isArray(prefs.audioLanguages) ? prefs.audioLanguages.filter(Boolean) : [];
  let inferred = false;

  // Region fallback: no explicit audio-language preference -> borrow the request's
  // Accept-Language so a regional device still ranks local content first. Only fills an
  // empty preference list; a deliberate household choice always wins.
  if (!audioLangs.length) {
    const implied = primaryLanguageFromHeader(ctx.languageHeader);
    if (implied) { audioLangs = [implied]; inferred = true; }
  }
  if (!audioLangs.length) return 0;

  // Normalize the item's languages to ISO-639-2 via langOf.
  const itemLangs = (Array.isArray(item.languages) ? item.languages : [])
    .map((c) => langOf(c))
    .filter(Boolean);

  let langBoost = 0;

  // Position-weighted language match: first preference is worth the most.
  for (let i = 0; i < audioLangs.length; i++) {
    const pref = langOf(audioLangs[i]);
    if (itemLangs.includes(pref)) {
      // Explicit: position 0 = first choice (+60), then -30 per fallback. An inferred
      // region signal is weaker, so it starts at +40 and never overtakes a real choice.
      const base = inferred ? 40 : 60;
      const weight = Math.max(10, base - i * 30);
      langBoost = Math.max(langBoost, weight);
      break; // first match wins; don't stack further positions
    }
  }

  // Indian-origin bonus (region signal, independent of language match).
  const originBoost = isIndianOrigin(item) ? 40 : 0;

  // Combine: language match and origin reinforce each other, capped at 100.
  return Math.min(100, langBoost + originBoost);
}

/**
 * Task-57: the stable locale lift for one finished shelf.
 *
 * A row arrives already ordered by whatever its editor chose — rating, release date, taste
 * affinity, the addon's own upstream ranking. This walks that order once and moves every item
 * that matches the household's preferred audio language or region toward the FRONT of the row,
 * without ever swapping two items that carry the same boost: ties keep the editor's order, so
 * "Netflix-style" row organisation survives intact and only the local/Bollywood-Hindi titles
 * float to the top of each shelf. Sorting is stable by index, so the result never depends on
 * object identity or on two runs of the same row disagreeing.
 *
 * The boost itself is the same additive score `boostFor` computes for search and the discover
 * shelf, so one preference model answers every ranked surface (see hub/index.js buildRow).
 *
 * @param {Array<object>} items  The row's finished items.
 * @param {object} ctx          The request context (`prefs.audioLanguages`, optional `languageHeader`).
 * @returns {Array<object>}     The same items, locale-lifted, in a new array.
 */
function sortByLocaleBoost(items, ctx) {
  if (!Array.isArray(items) || items.length < 2) return items;
  const scored = items.map((item, index) => ({ item, index, boost: boostFor(item, ctx) }));
  scored.sort((a, b) => (b.boost - a.boost) || (a.index - b.index));
  return scored.map((s) => s.item);
}

module.exports = { boostFor, isIndianOrigin, sortByLocaleBoost, INDIA_LANGUAGES };