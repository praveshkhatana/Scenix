'use strict';
const RANKED_TYPES = new Set(['movie', 'series', 'channel']);

module.exports = {
  id: 'top10',
  // The row ranks what THIS person watched: the store keeps one progress map per profile, so the
  // title says whose ten it is instead of pretending the house shares one memory.
  title: 'Top 10 you watched',
  // `rank` is a card kind both clients understand: the web drawer numbers the tiles (js/plugins.js
  // registerRow('top10')), and the native BrowseActivity adapter paints the numeral when row.card is
  // 'rank'. The item order IS the rank — position is the signal, on every surface.
  card: 'rank',
  order: 20,
  scope: 'all',
  max: 10,

  async build(ctx) {
    const ids = ctx.store.topWatchedIdentities(ctx.profile.id, ctx.now);
    if (!ids.length) return [];
    // Read warm catalogue cards first, then give the highest-ranked missing titles one bounded
    // metadata lookup so titles found through search can still rank.
    const library = await Promise.race([
      ctx.library().catch(() => []),
      new Promise((resolve) => setTimeout(() => resolve([]), 320).unref()),
    ]);
    const known = new Map(library.map((item) => [item.identity, item]));
    const missing = ids.filter((id) => !known.has(id)).slice(0, 12);
    await Promise.all(missing.map(async (id) => {
      const item = await ctx.metaOnly(id, null, 240).catch(() => null);
      if (item) known.set(id, item);
    }));
    return ids.map((id) => known.get(id)).filter((item) => item && RANKED_TYPES.has(item.type));
  },
};
