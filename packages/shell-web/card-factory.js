/* ==========================================================================
   packages/shell-web/card-factory.js - the ONE owner of item-to-sc-card wiring.

   r200 consolidation wave. Five screens built sc-cards from library items in
   five private copies of the same twelve lines, and the copies drifted:
   browse and mylist printed `${year} · ${durationMin}m` unconditionally (a hub
   item without a year showed "undefined"), search formatted minutes bare while
   home formatted hours through fmtDuration (which existed in two private
   copies), and the synopsis/match/rating/progress pass-throughs landed on some
   surfaces in r198 and were forgotten on others. Every one of those was a
   duplication bug, not a design choice.

   The contract here is intentionally narrow: shape decides the art priority
   and the CSS slot, everything else is guarded pass-through so a surface never
   prints a fact it did not receive. Screens keep their local extras (save-star
   closures, toast callbacks, repaint hooks) via opts.star / opts hooks; nothing
   screen-specific lives in this file.

   Shape rules (components.css is the pixel owner):
     'poster' -> portrait slot, poster-first art chain.
     'land'   -> wide slot, backdrop-first art chain.
     omitted  -> base 16:9 shelf/grid box, backdrop-first art chain.
   ========================================================================== */

/** House duration format. Single owner; every screen imports this. */
export function fmtDuration(min) {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

/** The honest meta line: only facts that arrived, joined once. */
export function cardMeta(item) {
  const parts = [];
  if (item.year) parts.push(String(item.year));
  if (item.durationMin) parts.push(fmtDuration(item.durationMin));
  return parts.join(' · ');
}

/**
 * Build one sc-card from a library item.
 * @param {object} item library entry (mock or hub shape).
 * @param {object} [opts] { shape: 'poster'|'land', star: Node, rank: Number,
 *                          now: String, topClass: String }
 */
export function makeCard(item, opts = {}) {
  const card = document.createElement('sc-card');
  card.dataset.id = item.id;
  card.posterSpec = item.posterSpec;
  if (opts.shape) card.dataset.shape = opts.shape;
  /* Wave 12 honesty plus wave-17 art chains: portrait slots lead with the
     poster, wide and base slots lead with the backdrop still; both walk
     real -> seed -> stage-light through artFallback. */
  if (opts.shape === 'poster') {
    if (item.poster) card.art = item.poster;
    else if (item.backdrop) card.art = item.backdrop;
    card.artFallback = item.posterFallback || item.backdropFallback || null;
  } else {
    if (item.backdrop) card.art = item.backdrop;
    else if (item.poster) card.art = item.poster;
    card.artFallback = item.backdropFallback || item.posterFallback || null;
  }
  card.meta = cardMeta(item);
  /* Guarded pass-throughs: a surface shows a fact only when it arrived. */
  if (item.synopsis) card.synopsis = item.synopsis;
  if (item.rating) card.rating = String(item.rating);
  if (typeof item.match === 'number') card.match = item.match;
  if (typeof item.progress === 'number' && item.progress > 0) card.progress = item.progress;
  if (opts.rank != null) card.rank = opts.rank;
  if (opts.now) card.now = opts.now;
  if (opts.topClass) card.classList.add(opts.topClass);
  if (opts.star) card.append(opts.star);
  return card;
}
