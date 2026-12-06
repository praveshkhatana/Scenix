'use strict';

const taste = require('../core/taste');
const { langOf } = require('../core/media');

const countries = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
const indiaLanguages = new Set(['hin', 'pan', 'ben', 'tam', 'tel', 'kan', 'mal', 'mar', 'guj', 'ori', 'asm']);
const countryAliases = {
  GB: ['united kingdom', 'uk', 'great britain'],
  KR: ['south korea', 'republic of korea', 'korea'],
  US: ['united states', 'usa', 'united states of america'],
};

function countryCode(value) {
  const code = String(value || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) && countries.of(code) ? code : null;
}

function regionFor(ctx) {
  const selected = countryCode(ctx.prefs?.contentRegion);
  if (selected) return selected;

  const locales = String(ctx.languageHeader || '').slice(0, 240).split(',');
  for (const locale of locales) {
    const [tag, quality] = locale.trim().split(';');
    if (!tag || (quality && Number(quality.split('=')[1]) === 0)) continue;
    try {
      const region = countryCode(new Intl.Locale(tag).region);
      if (region) return region;
    } catch (e) { /* another language range may carry a region */ }
  }
  // Indian-language audio preferences are a region signal even on devices with no regional locale.
  return (ctx.prefs?.audioLanguages || []).some((language) => indiaLanguages.has(langOf(language)))
    ? 'IN' : null;
}

module.exports = {
  id: 'regional',
  title: 'Regional picks',
  card: 'poster',
  order: 16,
  scope: 'adult',
  max: 26,

  label(ctx) {
    const region = regionFor(ctx);
    return region ? 'Picks for ' + countries.of(region) : null;
  },

  async build(ctx) {
    const region = regionFor(ctx);
    if (!region) return [];
    const tags = new Set([region.toLowerCase(), countries.of(region).toLowerCase(), ...(countryAliases[region] || [])]);
    const items = await ctx.library();
    const fingerprint = await taste.fingerprintFor(ctx);
    const history = new Set(taste.historyFor(ctx.store, ctx.profile.id, ctx.now).map((entry) => entry.identity));
    const found = [];
    for (const item of items) {
      if (!['movie', 'series'].includes(item?.type) || history.has(item.identity)
          || ctx.store.reactionFor(ctx.profile.id, item.identity) === 'dislike') continue;
      const country = String(item.country || '').toLowerCase().split(/[,;|/]/).map((tag) => tag.trim());
      const exact = country.some((tag) => tags.has(tag));
      const language = !country.some(Boolean) && region === 'IN'
        && (item.languages || []).some((code) => indiaLanguages.has(langOf(code)));
      if (!exact && !language) continue;
      const score = (exact ? 2 : 1) + (fingerprint ? taste.affinity(item, fingerprint) : 0)
        + (Number(item.rating?.value) || 0) / 20;
      found.push({ item, score });
    }
    return found.sort((a, b) => b.score - a.score).map(({ item }) => item);
  },
};
