'use strict';
/*
 * engines/builtin/rangeparse.js — HTTP Range semantics, done once and tested offline.
 *
 * Why this exists: `/play/<hash>/<fileId>` is the only part of this engine a player talks to directly,
 * and both players that matter — Android's ExoPlayer/media3 and every browser <video> — drive playback
 * entirely through Range requests. A wrong answer here is not a subtle bug: ExoPlayer treats a missing
 * Accept-Ranges or a 200-instead-of-206 as "this stream cannot be seeked", disables seeking in the UI,
 * and a mis-clamped window silently plays half a file. core/readahead.js fetches its windows from
 * exactly this URL too, so the window maths below has to agree with what readahead asks for.
 *
 * Cases, per RFC 7233 §3.1:
 *   bytes=0-1023      first 1 KiB
 *   bytes=1048576-    open-ended: everything from an offset (what a media3 *seek* looks like)
 *   bytes=-4096       the last 4 KiB (suffix length)
 *   bytes=0-99,200-299 several ranges: this engine serves the first and says so, because a multipart
 *                     byterange response is something no streaming player in this product asks for and
 *                     something ExoPlayer does not parse at all.
 * Suffix ranges and open-ended ranges must both clamp to the file's real length, which the caller only
 * knows after metadata resolved — hence `size` is an argument here rather than a constant.
 */

/**
 * Parse a Range header against a known content length.
 * Returns { start, end } (inclusive, always within the file), or
 *         { ignore: true } when the header is absent or unrecognised (serve the whole file), or
 *         { bad: true }     when a syntactically valid range cannot be satisfied (answer 416).
 */
function parseRange(header, size) {
  if (!header) return { ignore: true };
  const text = String(header).trim();
  if (!/^bytes=/i.test(text)) return { ignore: true };
  const spec = text.replace(/^bytes=/i, '').split(',')[0].trim(); // first range only, see header comment
  const m = /^(\d*)\s*-\s*(\d*)$/.exec(spec);
  if (!m || (!m[1] && !m[2])) return { ignore: true };
  if (size <= 0) return { ignore: true }; // length unknown yet: serve what we can, no clamp possible
  if (m[1] && !m[2]) {
    const start = Number(m[1]);
    if (!Number.isFinite(start) || start >= size) return { bad: true };
    return { start, end: size - 1 };
  }
  if (!m[1] && m[2]) {
    const n = Number(m[2]);
    if (!Number.isFinite(n) || n <= 0) return { bad: true };
    const len = Math.min(n, size);
    return { start: size - len, end: size - 1 };
  }
  const start = Number(m[1]); const end = Number(m[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return { ignore: true };
  if (start > end || start >= size) return { bad: true };
  return { start, end: Math.min(end, size - 1) };
}

module.exports = { parseRange };
