/*
 * packages/core/prefs.js — what this profile wants a stream to be, in one place.
 *
 * Ported for Scenix v2 from p81 hub/core/prefs.js (recovered verbatim from git history,
 * `git show '1f495e6^:hub/core/prefs.js'`). core/source-ranking.js has named this module
 * as its prefsResolve dependency since the port; until now the module itself stayed behind.
 *
 * Three deltas from the p81 original, all forced by the browser shell:
 *   1. CommonJS -> ES module (named exports; no module.exports).
 *   2. require('./settings') is gone. The one household fallback it fed (settings.languages())
 *      arrives as resolve()'s second argument instead: this module owns no settings store,
 *      the caller wires one. Same derivation, one less hidden dependency.
 *   3. The four operator knobs (QUALITY_CAP, KIDS_QUALITY_CAP, SIZE_CAP_GB, MAX_BITRATE_MBPS)
 *      stay behind a typeof-process guard: the browser build ignores them, and a future node
 *      host - the .24 hub revival - can still override from outside exactly like p81 did.
 * Everything else - the ladder table, the alias spellings, the derivation chain, the guards -
 * is the p81 logic unchanged.
 *
 * One honesty note on spelling: p81 profile rows carried kind: "adult" | "kids"; the v2
 * profile store seeds a kids BOOLEAN. isKidsProfile() accepts both so a migrated row keeps
 * its ceiling and a new row gets the v2 spelling. capFor() is the sole owner of that decision.
 *
 *   audioLanguages  first choice, then fallbacks, ISO-639-1 codes ("hin", "eng", "pan")
 *   quality         "highest" | "lowest" — how much the picture matters against everything else
 *   qualityCap      "auto" | "4k" | "1080p" | "720p" | "480p" — the sharpest picture this profile asks
 *                   for. Defaults to 1080p for an adult profile and 720p for a kids one: a 1080p file is
 *                   the sweet spot for a living-room Wi-Fi link, and a kid's player should not be asked
 *                   to buffer a 20 GB remux. "auto" asks for the sharpest thing that exists.
 *   maxSizeGB       files above this are dropped by the size-cap rule; derived from qualityCap unless
 *                   the profile says otherwise, because the two are the same decision spelled twice
 *   preferAdaptive  HTTP/HLS/ladder sources score above a torrent of the same quality: no peers to
 *                   wait for, and it can be buffered and seeked by any player
 *   maxBitrateMbps  a ceiling for the network this house actually has; over-ceiling sources sink. Not
 *                   set at all for 1080p/4k caps — a 6 Mbps clamp would silently forbid 1080p.
 */

/* Operator knobs: present under node (a future hub host), absent in the browser. */
const OPERATOR_ENV = (typeof process !== 'undefined' && process && process.env) ? process.env : {};

/* What each requested level means in bytes and bandwidth, and how it ranks against a source's own
   quality string. A 1080p Blu-ray rip is ~4-8 GB; a 4K remux is 15-25 GB. These are ceilings for what
   the addons are allowed to keep, not claims about a specific file. */
export const LEVELS = {
  '480p': { rank: 2, maxSizeGB: 2, maxBitrateMbps: 4 },
  '720p': { rank: 3, maxSizeGB: 4, maxBitrateMbps: 8 },
  '1080p': { rank: 4, maxSizeGB: 8, maxBitrateMbps: null },
  '4k': { rank: 5, maxSizeGB: 25, maxBitrateMbps: null },
  auto: { rank: 99, maxSizeGB: 25, maxBitrateMbps: null }, // "sharpest thing that exists"
};

/* The words a person actually types in a settings screen, mapped onto the levels above. */
export const CAP_ALIASES = {
  auto: 'auto', any: 'auto', highest: 'auto', off: 'auto',
  '4k': '4k', '2160p': '4k', uhd: '4k', '4k uhd': '4k',
  '1080p': '1080p', fullhd: '1080p', fhd: '1080p', '1080': '1080p',
  '720p': '720p', hd: '720p', '720': '720p',
  '480p': '480p', sd: '480p', '480': '480p',
};

export const ADULT_CAP = OPERATOR_ENV.QUALITY_CAP || '1080p';
export const KIDS_CAP = OPERATOR_ENV.KIDS_QUALITY_CAP || '720p';
/* An operator can still force one size ceiling for every profile with SIZE_CAP_GB; when they do, that
   number wins over the derived one, because it is the explicit answer to "our line is this thin". */
const SIZE_CAP_GB_ENV = Number(OPERATOR_ENV.SIZE_CAP_GB || 0) || null;
const BITRATE_ENV = Number(OPERATOR_ENV.MAX_BITRATE_MBPS || 0) || null;

/* p81 read profile.kind; the v2 store seeds a kids boolean. Both spellings are honored here and
   nowhere else - a profile row's ceiling must not depend on which generation wrote the row. */
function isKidsProfile(profile) {
  if (!profile) return false;
  if (profile.kids === true) return true;
  return String(profile.kind || '').trim().toLowerCase() === 'kids';
}

export function capFor(profile) {
  const raw = String((profile && profile.prefs && profile.prefs.qualityCap) || '').trim().toLowerCase();
  const cap = CAP_ALIASES[raw];
  if (cap) return cap;
  /* Not spelled, or spelled wrong: the profile's kind decides, and the word the profile actually used
     is reported back through `qualityCapAsked` rather than quietly treated as "no ceiling". */
  return isKidsProfile(profile) ? KIDS_CAP : ADULT_CAP;
}

/* Empty on purpose: shipping ['hin','eng'] would make one family's tastes the product's.
   The household's chosen languages fill this in at resolve() time, never at rest. */
const PROFILE_DEFAULTS = {
  audioLanguages: [],
  quality: 'highest',
  preferAdaptive: true,
  xxxEnabled: false,
};

/* The one door. Everything a rule or a screen needs to know about "what this profile allows"
   comes out of here, derived: caps normalized, ceilings filled from the level table, guards applied.
   householdLanguages is the p81 settings.languages() slot - an array-or-empty, owned by the caller. */
export function resolve(profile, householdLanguages = []) {
  const p = (profile && profile.prefs) || {};
  const levelKey = capFor(profile);
  const level = LEVELS[levelKey] || LEVELS.auto;

  const out = {
    ...PROFILE_DEFAULTS,
    ...p,
    /* Derived winners first: the raw prefs spread above must never outrank them. */
    qualityCap: levelKey,
    qualityCapAsked: p.qualityCap == null ? '' : String(p.qualityCap),
    maxSizeGB: SIZE_CAP_GB_ENV || p.maxSizeGB || level.maxSizeGB,
    maxBitrateMbps: BITRATE_ENV || p.maxBitrateMbps || level.maxBitrateMbps || null,
  };

  /* Guards: a stored number that is not a usable number falls back to the level's, never crashes. */
  if (!Number.isFinite(out.maxSizeGB) || out.maxSizeGB <= 0) out.maxSizeGB = level.maxSizeGB;
  if (!Number.isFinite(out.maxBitrateMbps) || out.maxBitrateMbps <= 0) out.maxBitrateMbps = null;
  if (out.quality !== 'highest' && out.quality !== 'lowest') out.quality = 'highest';
  out.preferAdaptive = p.preferAdaptive !== false;
  if (!Array.isArray(out.audioLanguages) || !out.audioLanguages.length) {
    out.audioLanguages =
      (profile && Array.isArray(profile.languages) && profile.languages.length)
        ? [...profile.languages]
        : (Array.isArray(householdLanguages) ? [...householdLanguages] : []);
  }

  /* The bridge into source ranking: the level's rank (auto = 99, "sharpest that exists") and the
     size ceiling in bytes, the two numbers rules/size_cap.js and the ranker consume directly. */
  out.qualityRank = level.rank;
  out.maxSizeBytes = Math.round(out.maxSizeGB * 1e9);
  return out;
}

/* resolve(null) is pure and side-effect free: an adult-shaped default object. Safe to import. */
export const DEFAULTS = resolve(null);