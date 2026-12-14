'use strict';
// Wave 312: this row is "top TEN YOU WATCHED" — titles, not places. Channel-kind items (the `norm:*`
// live feeds) rode into it and took slots meant for films and shows, so they are excluded here. The
// row shrinks honestly when fewer real titles remain; it never pads the count back up.
const RANKED_TYPES = new Set(['movie', 'series']);

module.exports = {
  id: 'top10',
  // The row ranks what THIS person watched: the store keeps one progress map per profile, so the
  // title says whose ten it is instead of pretending the house shares one memory.
  title: 'Top 10 you watched',
  // `rank` is a card kind both clients understand: the web drawer numbers the tiles (js/plugins.js
  // registerRow('top10')), and the native BrowseActivity adapter paints the numeral when row.card is
  // 'rank'. The item order IS the rank — position is the signal, on every surface.
  card: 'rank',
  // build 96 loop: the Netflix case study asks for ranked lists to hold their own prominence, not to sit
  // below every taste shelf. Right after Continue watching keeps the two personal signals together — what
  // was interrupted, then what this person loves — above the curated discovery rows.
  order: 11,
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
    return ids.map((id) => known.get(id)).filter((item) => item && RANKED_TYPES.has(item.type)
      && !String(item.identity || '').startsWith('norm:'));
  },
};
