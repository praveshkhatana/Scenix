/* ==========================================================================
   packages/shell-web/stream-ranking.js - the browser-side home of the p81
   source-ranking rule.

   The rule itself lives in packages/core/source-ranking.js (zero imports, golden
   fixtures prove it byte-for-byte). This module is the wiring layer that lets the
   web shell borrow it without the core ever knowing a browser exists:

   - Every dep the rule demands is satisfied HONESTLY. Nothing is faked to look
     alive: liveHealth.get, the readahead probes and the debridge bonuses answer
     null/false/0 because the browser shell genuinely has no peer-health feed, no
     host memo, and no account yet. When those arrive, each replaces one dep -
     the rule never changes.
   - probeEnabled is false ON PURPOSE: the rule's probe lane measures real fetches,
     ages them, and tags results; with nothing measured yet, running it would stamp
     "measured" onto guesses. Metadata-only ranking (language, caps, quality ladder,
     peer counts, size discipline) is what ships today. Flipping this flag is the
     day probes land - one line, here.
   - ctx is read at CALL time, not construction time: profile switches and
     per-profile caps take effect on the next request with no rebinding.
   ========================================================================== */
import { createSourceRanker } from '../core/source-ranking.js';
import { resolve } from '../core/prefs.js';
import { BANDS, rankOf, peersOf, withinTierCompare } from '../core/quality.js';

/* Deterministic id stand-in for the p81 probe hash (_addon/provider/kind/quality/...).
   FNV-1a keeps it dependency-free and stable across reloads; the rule only asks for
   sourceId on copies that arrive without one, and the mock library always carries ids. */
function stableSourceId(source) {
  const text = String(
    (source && (source.id || source.url || source.infoHash || source.fileId)) || 'unknown',
  );
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

export function createStreamRanker(ctx) {
  let rule = null;

  function householdLanguages() {
    return (ctx.profile && Array.isArray(ctx.profile.languages)) ? [...ctx.profile.languages] : [];
  }

  function getRule() {
    if (!rule) {
      rule = createSourceRanker({
        /* The profile's own preferences decide caps and ranks; household languages
           ride along exactly the way p81's settings.languages() fed them. */
        prefsResolve: (profile) => resolve(profile, householdLanguages()),
        liveHealth: { get: () => null },
        probeMeasure: {
          limits: { OK_TTL_MS: 240000 },
          sourceId: stableSourceId,
        },
        readahead: { deadHostFor: () => null, dataSickFor: () => null, freshFailFor: () => null },
        settings: { languages: householdLanguages },
        quality: { BANDS, rankOf, peersOf, withinTierCompare },
        /* No account is wired in the shell yet, so no debridio bonus may pretend otherwise. */
        debridge: { accountKnows: () => false, cacheBonus: () => 0, backedBonus: () => 0 },
        /* r301: nothing has been measured yet in the browser shell. The probe lane
           fetches, ages and tags; running it now would call guesses measurements. */
        options: { probeEnabled: false },
      });
    }
    return rule;
  }

  return {
    /* Rank one item's copies. Never throws, never blocks a shelf: a broken rule
       hands back the original order and the screen renders it untouched. */
    async rank(streams, item) {
      const list = Array.isArray(streams) ? streams : [];
      if (!list.length) return list;
      try {
        const base = {
          ...(item && typeof item === 'object' ? item : {}),
          sources: list.map((s) => ({ ...s })),
        };
        const out = await getRule().apply(base, { profile: ctx.profile || null });
        return Array.isArray(out.sources) ? out.sources : list;
      } catch {
        return list;
      }
    },
  };
}

export default createStreamRanker;