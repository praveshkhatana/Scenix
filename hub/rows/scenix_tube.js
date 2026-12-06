'use strict';

module.exports = {
  id: 'scenix-tube-home',
  title: 'ScenixTube',
  card: 'poster',
  order: 17,
  scope: 'all',
  max: 30,
  prewarm: false,

  async build(ctx) {
    return ctx.catalog('kids-yt', 'yt_kids');
  },
};
