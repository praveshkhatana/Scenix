'use strict';

const { createHash } = require('node:crypto');
const { catalogsOf } = require('./catalogs');
const { dedupe } = require('./merge');
const ranking = require('./ranking');

const DAY_MS = 86400000;
const MAX_PAGE_READS = 4;
const CANDIDATE_MAX = 240;
const FIXED_POSTERS = new Set(['mylist', 'latenight', 'scenix-tube-home']);
const KEEP_WHEN_SMALL = new Set(['because', 'because-2', 'moodboard', 'regional']);

function sharesPreview(row) {
  return row.card === 'poster' && !FIXED_POSTERS.has(row.id);
}

/** Give each discovery shelf a chance to claim its best unseen card before filling any one shelf. */
function allocatePreviews(rows, fallbackLimit) {
  const shown = new Set();
  const pending = [];
  for (const row of rows) {
    const limit = row.previewLimit || fallbackLimit;
    if (sharesPreview(row)) {
      pending.push({ row, candidates: row.items, cursor: 0, limit });
      row.items = [];
    } else {
      row.items = row.items.slice(0, limit);
      for (const item of row.items) shown.add(item.identity);
    }
  }

  for (let place = 0; place < fallbackLimit; place++) {
    for (const shelf of pending) {
      if (shelf.row.items.length >= shelf.limit) continue;
      while (shelf.cursor < shelf.candidates.length) {
        const item = shelf.candidates[shelf.cursor++];
        if (shown.has(item.identity)) continue;
        shown.add(item.identity);
        shelf.row.items.push(item);
        break;
      }
    }
  }

  // A small catalogue can still explain why an individual viewer has a specific recommendation.
  // Keep one representative when every good match already appears elsewhere on this Home screen.
  for (const { row, candidates } of pending) {
    if (row.items.length || !candidates.length) continue;
    if (KEEP_WHEN_SMALL.has(row.id) || row.id.startsWith('category:')) row.items.push(candidates[0]);
  }
}

/** One bounded extra page per provider, rotated on a fixed day so repeated Home requests hit cache. */
async function extraCatalogPages(ctx, day) {
  const entries = await catalogsOf(ctx);
  const pagesByProvider = new Map();
  for (const { provider, cat } of entries) {
    const extras = cat.extra || [];
    if (cat.type && cat.type !== 'movie' && cat.type !== 'series') continue;
    let extra;
    if (extras.includes('skip')) extra = { skip: (1 + day % 3) * 50 };
    else if (extras.includes('page') && !extras.includes('search')) extra = { page: 2 + day % 3 };
    else continue;
    if (!pagesByProvider.has(provider.id)) pagesByProvider.set(provider.id, []);
    pagesByProvider.get(provider.id).push({ catalog: cat.id, extra });
  }
  const reads = [...pagesByProvider].slice(0, MAX_PAGE_READS).map(([provider, pages]) => {
    const { catalog, extra } = pages[day % pages.length];
    return ctx.catalog(provider, catalog, extra, 600);
  });
  return (await Promise.all(reads)).flat();
}

async function recommendations(ctx) {
  const day = Math.floor(ctx.now / DAY_MS);
  const [library, deeper] = await Promise.all([ctx.library(), extraCatalogPages(ctx, day)]);
  const profileId = ctx.profile.id;
  const buckets = new Map();
  const ranked = dedupe([...library, ...deeper], ctx.priorities)
    .filter((item) => {
      if (item.type !== 'movie' && item.type !== 'series') return false;
      if (!item.title || (!item.poster && !item.backdrop)) return false;
      if (ctx.store.reactionFor(profileId, item.identity) === 'dislike') return false;
      const progress = ctx.store.progressFor(profileId, item.identity);
      return !progress.positionMs && !progress.watchedMs;
    })
    .map((item) => ({
      item,
      boost: ranking.boostFor(item, ctx),
      order: createHash('sha256').update(`${day}:${profileId}:${item.identity}`).digest().readUInt32BE(),
    }))
    // Prefer the user's audio language first, then fall back to the daily hash for
    // diversity within each boost tier. The boost is bounded (0-100) so genuinely
    // interesting non-matching content still appears — it just ranks lower.
    .sort((a, b) => b.boost - a.boost || a.order - b.order);

  for (const { item } of ranked) {
    const genre = String(item.genres?.[0] || '').trim().toLowerCase();
    const key = `${item.type}:${genre}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  const picks = [];
  for (let depth = 0; picks.length < Math.min(ranked.length, CANDIDATE_MAX); depth++) {
    for (const bucket of buckets.values()) {
      if (bucket[depth]) picks.push(bucket[depth]);
    }
  }
  return picks.slice(0, CANDIDATE_MAX);
}

module.exports = { sharesPreview, allocatePreviews, recommendations };
