'use strict';
/*
 * rows/moodboard.js — a shelf built from what this person liked and watched.
 *
 * Like / love / dislike and background watches already live on the box (core/taste.js). There is no
 * recommendation service and no network call here: the row is the highest-affinity titles this
 * profile has not seen yet, with variety across genres before adding more matches from the same
 * genre. It stays quiet until the profile has enough taste history to build a shelf.
 */
const taste = require('../core/taste');
const moodLabels = new Map([
  ['comedy', 'In the mood for a laugh'],
  ['action', 'In the mood for action'],
  ['mystery', 'A mystery to get lost in'],
  ['thriller', 'In the mood for suspense'],
  ['romance', 'In the mood for romance'],
  ['sci-fi', 'Explore more sci-fi'],
]);

module.exports = {
  id: 'moodboard',
  title: 'Picked for you',
  card: 'poster',
  order: 14,
  scope: 'all',
  max: 24,

  async label(ctx) {
    const fp = await taste.fingerprintFor(ctx);
    const [top] = [...(fp?.genres || [])].sort((a, b) => b[1] - a[1]);
    return top ? moodLabels.get(top[0]) : null;
  },

  async build(ctx) {
    const items = await ctx.library();
    return taste.moodBoard(ctx, items, 60);
  },
};
