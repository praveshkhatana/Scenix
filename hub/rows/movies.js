'use strict';
/*
 * rows/movies.js — the Movies section: everything this hub carries that is a film.
 *
 * A row plugin rather than a client-side filter, because the hub decides what exists: the nav tab is
 * offered only when this shelf answers with something, and the section page and a "See all" would
 * open the same answer. `home: false` makes it a section, not a shelf — the home screen keeps its
 * curated shape, and this row exists for the tab above it. Newest release first; a film with no
 * known release date sorts last rather than disappearing.
 */
module.exports = {
  id: 'movies',
  title: 'Movies',
  card: 'poster',
  order: 60,
  scope: 'all',
  home: false,
  max: 300,

  async build(ctx) {
    const items = await ctx.library();
    const live = items.filter((it) => it.type === 'movie');
    // An upstream rate-limit window can leave the live walk with almost nothing. The tiles this
    // hub already resolved stay answerable from cache, so the section degrades to a real library
    // instead of a blank tab. Cached legs join below the live ones, deduped by identity, and the
    // placeholder an addon publishes while it is throttled is never offered as a film.
    const THIN = 20;
    let out = live;
    if (live.length < THIN && typeof ctx.cachedTiles === 'function') {
      const seen = new Set(out.map((it) => it.identity));
      const fill = ctx.cachedTiles('movie').filter((it) => !seen.has(it.identity)
        && !/rate.?limit/i.test(String(it.title || '')));
      out = out.concat(fill);
    }
    return out
      .sort((a, b) => (Number(b.releasedAt) || 0) - (Number(a.releasedAt) || 0)
        || String(a.title || '').localeCompare(String(b.title || '')))
      .slice(0, this.max);
  },
};
