'use strict';
/*
 * rows/series.js — the Series section: every show this hub carries.
 *
 * Same contract as rows/movies.js: a section for the nav tab, not a shelf on Home (`home: false`).
 * Newest first release wins the top; a series with no known date sorts last rather than vanishing,
 * because "no date known" is the hub being incomplete, not the show being old.
 */
module.exports = {
  id: 'series',
  title: 'Series',
  card: 'poster',
  order: 61,
  scope: 'all',
  home: false,
  max: 300,

  async build(ctx) {
    const items = await ctx.library();
    const live = items.filter((it) => it.type === 'series');
    // Same degradation rule as rows/movies.js: a thin live walk falls back to the tiles this hub
    // has already resolved so the tab stays a library, never a blank screen.
    const THIN = 20;
    let out = live;
    if (live.length < THIN && typeof ctx.cachedTiles === 'function') {
      const seen = new Set(out.map((it) => it.identity));
      const fill = ctx.cachedTiles('series').filter((it) => !seen.has(it.identity)
        && !/rate.?limit/i.test(String(it.title || '')));
      out = out.concat(fill);
    }
    return out
      .sort((a, b) => (Number(b.releasedAt) || 0) - (Number(a.releasedAt) || 0)
        || String(a.title || '').localeCompare(String(b.title || '')))
      .slice(0, this.max);
  },
};
