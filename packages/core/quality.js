/*
 * packages/core/quality.js — the picture-quality ladder, ported for Scenix v2.
 *
 * Provenance: transcribed verbatim from p81 hub/core/quality.js (BANDS lines 34-42,
 * rankOf 47-51, peersOf 286-300, withinTierCompare 251-268), via the transcription
 * the golden fixture already carried (packages/core/__fixtures__/ranking-golden/fixtures.mjs).
 * In v2 this module IS the deps.quality seam of core/source-ranking.js: the rule asks
 * these four functions what a band means and how two copies inside one tier compare.
 * Zero imports, zero state - a table and three pure readers.
 *
 * Deliberate non-move: the Mbps pricing table (QUALITY_MBPS) stays inside
 * source-ranking.js. It prices bandwidth for the rule's own estimate; the ladder owns
 * sharpness, not price, and keeping the split is what lets source-ranking.js stay
 * import-free.
 */

export const BANDS = [
  { band: '360p', rank: 1, name: '360p' },
  { band: '480p', rank: 2, name: '480p' },
  { band: '576p', rank: 2, name: '576p' },
  { band: '720p', rank: 3, name: '720p' },
  { band: '1080p', rank: 4, name: '1080p' },
  { band: '1440p', rank: 4.5, name: '1440p' },
  { band: '2160p', rank: 5, name: '4K' },
];

const BAND_RANK = Object.fromEntries(BANDS.map((b) => [b.band, b.rank]));

export function rankOf(band) {
  const r = BAND_RANK[String(band || '').toLowerCase()];
  return Number.isFinite(r) ? r : 0;
}

export function peersOf(source) {
  if (!source) return null;
  // `Number(null)` is 0, so a field that is merely absent must be tested before it is ever converted.
  const count = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const peers = count(source.peers);
  if (peers !== null) return peers;
  return count(source.seeders);
}

export function withinTierCompare(a, b) {
  const sa = Number(a && a.sizeBytes), sb = Number(b && b.sizeBytes);
  const ka = Number.isFinite(sa) && sa > 0, kb = Number.isFinite(sb) && sb > 0;
  if (ka && kb && sa !== sb) return sa - sb;
  if (ka !== kb) return ka ? -1 : 1;
  const pa = peersOf(a), pb = peersOf(b);
  const ja = pa !== null, jb = pb !== null;
  if (ja && jb && pa !== pb) return pb - pa;
  if (ja !== jb) return ja ? -1 : 1;
  return 0;
}