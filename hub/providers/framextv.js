'use strict';
/*
 * providers/framextv.js — an aggregator addon, not a host of its own.
 *
 * FrameXTV answers a title by asking several upstream scrapers and then handing back whichever one
 * produced a working stream. This provider keeps that behaviour behind the hub's own contract: the
 * catalogs are ordinary rows, `sources()` returns rows the ranking rule can score, and `play()` hands
 * the client one URL at a time. The upstream host is a setting (`FRAMEXTV_API`), not a constant in a
 * client, so a deployment can point it at a mirror without editing either the app or this file.
 *
 * Two shape limits are handled honestly:
 *   · Movies can be addressed by IMDb or by the aggregator's numeric id.
 *   · Series need the aggregator's numeric TMDB id. An IMDb show is resolved by searching the
 *     aggregator for the title the metadata already gave us; no other source is named in code.
 *
 * The stream cache is deliberately small. Upstream URLs expire, so a cached row is used to render a
 * list, while `play()` refreshes the stream before handing the URL to a player.
 */

const media = require('../core/media');
const transport = require('../core/addons').util;

const PROVIDER_ID = 'framextv';
const DEFAULT_BASE = 'https://api.framextv.cc';
const BASE = String(process.env.FRAMEXTV_API || DEFAULT_BASE).replace(/\/+$/, '');
const UA = process.env.FRAMEXTV_UA || 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
const STREAM_TTL_MS = Number(process.env.FRAMEXTV_STREAM_TTL_MS || 3 * 60 * 1000);
const CATALOG_TTL_MS = Number(process.env.FRAMEXTV_CATALOG_TTL_MS || 60 * 1000);
const REQUEST_TIMEOUT_MS = Number(process.env.FRAMEXTV_TIMEOUT_MS || 15000);
const ALTERNATE_TIMEOUT_MS = 1600;
const MAX_ALTERNATES = 2;
const EPISODE_ALTERNATE_TIMEOUT_MS = 3200;
const MAX_EPISODE_ALTERNATES = 3;
const EPISODE_STREAM_BUDGET_MS = 5500;
// This host's IPv4 connect can take more than Node's 250 ms dual-stack switch on a home Hub.
const CONNECT_ATTEMPT_TIMEOUT_MS = 1000;
// IDs exposed by the stock service. A primary's reply can temporarily omit a working provider.
const EPISODE_PROVIDER_POOL = ['musketeer', 'royal_champion', 'balloon', 'executioner'];

// Relay unwrap (FrameXTV finding): upstream sometimes hands back Cloudflare Workers URLs
// (*.workers.dev carrying origin=/ref=/url= query parameters) whose job is CORS and referrer
// dressing only. When the origin answers directly the worker hop is pure latency, so the inner
// URL is used instead. FRAMEXTV_SKIP_PROXY=0 restores the wrapped URL everywhere.
const SKIP_RELAY = process.env.FRAMEXTV_SKIP_PROXY !== '0';
const WORKERS_DEV_RE = /\.workers\.dev$/i;

function unwrapRelayUrl(raw) {
  const text = String(raw || '');
  if (!SKIP_RELAY || !text) return text;
  let u;
  try { u = new URL(text); } catch (e) { return text; }
  if (!WORKERS_DEV_RE.test(u.hostname)) return text;
  const inner = u.searchParams.get('url');
  if (!inner || !/^https?:\/\//i.test(inner)) return text;
  return inner;
}

const log = (...a) => console.log(new Date().toISOString(), ...a);

const LANG_WORDS = {
  hindi: 'hin', english: 'eng', punjabi: 'pan', tamil: 'tam', telugu: 'tel', malayalam: 'mal',
  kannada: 'kan', bengali: 'ben', marathi: 'mar', urdu: 'urd', gujarati: 'guj', russian: 'rus',
  spanish: 'spa', portuguese: 'por', french: 'fre', german: 'ger', italian: 'ita', japanese: 'jpn',
  korean: 'kor', chinese: 'chi', arabic: 'ara', turkish: 'tur', persian: 'per', polish: 'pol',
  ukrainian: 'ukr', dutch: 'dut', swedish: 'swe', norwegian: 'nor', danish: 'dan', finnish: 'fin',
  czech: 'cze', hungarian: 'hun', romanian: 'rum', bulgarian: 'bul', serbian: 'srp', croatian: 'hrv',
  slovak: 'slo', slovenian: 'slv', estonian: 'est', latvian: 'lav', lithuanian: 'lit', greek: 'gre',
  indonesian: 'ind', malay: 'may', thai: 'tha', vietnamese: 'vie', hebrew: 'heb',
};

const streamCache = new Map(); // identity -> { raw, at }
const streamRequests = new Map(); // identity -> the current request shared between simultaneous opens
const catalogCache = new Map(); // catalog id + page/query -> { body, at }
const titleCache = new Map(); // base identity -> { title, year, type }
const movieAliases = new Map();
// Verified by the FrameXTV movie metadata route with both its numeric and IMDb IDs.
// A cold catalog can use these crosswalks before any title has been opened.
const knownMovieAliases = new Map([
  ['framextv:1384514', 'imdb:tt34498564'],
  ['imdb:tt34498564', 'framextv:1384514'],
  ['framextv:1827341', 'imdb:tt51201275'],
  ['imdb:tt51201275', 'framextv:1827341'],
  ['framextv:1368337', 'imdb:tt33764258'],
  ['imdb:tt33764258', 'framextv:1368337'],
  ['framextv:1275779', 'imdb:tt15047880'],
  ['imdb:tt15047880', 'framextv:1275779'],
]);
const knownSeriesAliases = new Map([
  // The provider's numeric S01E01 response supplies this IMDb ID.
  ['framextv:1269', 'imdb:tt0083481'],
  ['imdb:tt0083481', 'framextv:1269'],
]);

// Generous enough that a household never notices it (a week of browsing is a few hundred identities),
// but bounded: these maps grow with every tile a search or catalog row touches, and an unbounded one
// is just a slow leak. Oldest-inserted entries go first, the same rule core/probe.js uses for its cap.
const CACHE_MAX = Number(process.env.FRAMEXTV_CACHE_MAX || 600);
function bounded(map) {
  while (map.size > CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function movieAlias(identity) {
  return knownMovieAliases.get(identity) || movieAliases.get(identity);
}

function rememberMovieAlias(numericId, imdbId) {
  if (!/^\d+$/.test(String(numericId)) || !/^tt\d+$/.test(imdbId)) return;
  const native = 'framextv:' + numericId;
  const canonical = 'imdb:' + imdbId;
  // An exact movie lookup can teach the catalog new aliases. Keep conflicting IDs separate.
  if (movieAlias(native) || movieAlias(canonical)) return;
  movieAliases.set(native, canonical);
  movieAliases.set(canonical, native);
  bounded(movieAliases);
}

// The aggregator rate limits. Building a home row fires a background stream ask for every tile it
// carries; fired all at once, every one comes back HTTP 429 and the tile cache fills with nothing.
// Background asks go through this one-at-a-time pacer, and a 429 stops background traffic for a
// minute — the upstream's own answer to being rushed. Viewer-facing calls (a detail page, a Play)
// do not queue: they are one round trip per tap, which the API serves happily.
const BG_GAP_MS = Number(process.env.FRAMEXTV_BG_GAP_MS || 700);
const BG_QUEUE_MAX = 24;
const bgQueue = new Map();
let bgNextAt = 0;
let bgPauseUntil = 0;
let bgTimer = null;
let bgActive = null;

function bgAsk(work, label) {
  if (bgActive === label || bgQueue.has(label) || bgQueue.size >= BG_QUEUE_MAX) return;
  bgQueue.set(label, work);
  scheduleBackgroundStream();
}

function scheduleBackgroundStream() {
  if (bgTimer || bgActive || !bgQueue.size) return;
  const wait = Math.max(0, Math.max(bgNextAt, bgPauseUntil) - Date.now());
  bgTimer = setTimeout(runBackgroundStream, wait);
  if (bgTimer.unref) bgTimer.unref();
}

async function runBackgroundStream() {
  bgTimer = null;
  const [label, work] = bgQueue.entries().next().value;
  bgQueue.delete(label);
  bgActive = label;
  bgNextAt = Date.now() + BG_GAP_MS;
  try {
    await work();
  } catch (e) {
    if (/429/.test(String((e && e.message) || ''))) {
      bgPauseUntil = Date.now() + 60000;
      log('FRAMEXTV RATE LIMIT', label, 'background stream traffic paused for 60 s');
    } else log('FRAMEXTV STREAM MISS', label, e.message || e.code || e.name);
  } finally {
    bgActive = null;
    scheduleBackgroundStream();
  }
}

async function api(path, params = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const u = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  }
  const body = await transport.get(u, timeoutMs, false, {
    userAgent: UA, autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS,
  });
  try { return JSON.parse(body); }
  catch (error) { throw new Error('unreadable FrameX response', { cause: error }); }
}

function parseStreamId(streamId) {
  const s = String(streamId || '');
  let m = /^framextv:([^:]+)(?::(\d+):(\d+))?$/.exec(s);
  if (m) {
    return {
      base: 'framextv:' + m[1], id: m[1],
      season: m[2] == null ? null : Number(m[2]),
      episode: m[3] == null ? null : Number(m[3]),
      source: 'framextv',
    };
  }
  m = /^imdb:(tt\d+)(?::(\d+):(\d+))?$/.exec(s);
  if (m) {
    return {
      base: 'imdb:' + m[1], id: m[1],
      season: m[2] == null ? null : Number(m[2]),
      episode: m[3] == null ? null : Number(m[3]),
      source: 'imdb',
    };
  }
  return { base: s, id: null, season: null, episode: null, source: 'other' };
}

function qualityBand(raw) {
  const q = String(raw || '');
  const m = /(\d{3,4})p/i.exec(q);
  if (m) return m[1] + 'p';
  if (/4k|2160|uhd/i.test(q)) return '2160p';
  return null;
}

function langsFromText(text) {
  const t = String(text || '').toLowerCase();
  const out = [];
  for (const [word, code] of Object.entries(LANG_WORDS)) {
    if (t.includes(word) && !out.includes(code)) out.push(code);
  }
  return out;
}

function langName(code) {
  const names = {
    hin: 'Hindi', eng: 'English', pan: 'Punjabi', tam: 'Tamil', tel: 'Telugu', mal: 'Malayalam',
    kan: 'Kannada', ben: 'Bengali', mar: 'Marathi', urd: 'Urdu', guj: 'Gujarati', rus: 'Russian',
    spa: 'Spanish', por: 'Portuguese', fre: 'French', ger: 'German', ita: 'Italian', jpn: 'Japanese',
    kor: 'Korean', chi: 'Chinese', ara: 'Arabic', tur: 'Turkish', per: 'Persian', pol: 'Polish',
    ukr: 'Ukrainian', dut: 'Dutch', swe: 'Swedish', nor: 'Norwegian', dan: 'Danish', fin: 'Finnish',
    cze: 'Czech', hun: 'Hungarian', rum: 'Romanian', bul: 'Bulgarian', srp: 'Serbian',
    hrv: 'Croatian', slo: 'Slovak', slv: 'Slovenian', est: 'Estonian', lav: 'Latvian',
    lit: 'Lithuanian', gre: 'Greek', ind: 'Indonesian', may: 'Malay', tha: 'Thai',
    vie: 'Vietnamese', heb: 'Hebrew',
  };
  return names[code] || code;
}

/**
 * The identity this provider is asked to stream. A series must always name an episode, because the
 * aggregator's stream endpoint needs season and episode and a bare show id returns whichever episode
 * its upstream scraper happened to pick.
 */
function streamKeyForItem(item) {
  const sid = String(item.streamId || item.identity || '');
  const p = parseStreamId(sid);
  if (!p.id) return null;
  const type = item.type === 'series' ? 'tv' : 'movie';
  const season = p.season == null && type === 'tv' ? 1 : p.season;
  const episode = p.episode == null && type === 'tv' ? 1 : p.episode;
  const base = type === 'tv' && p.source === 'imdb' ? knownSeriesAliases.get(p.base) || p.base : p.base;
  return {
    key: base + (type === 'tv' ? ':' + season + ':' + episode : ''),
    type, id: p.id, season, episode, base: p.base, source: p.source,
  };
}

function mapCatalogItem(v) {
  if (!v || v.id == null) return null;
  const type = v.type === 'tv' ? 'series' : v.type === 'movie' ? 'movie' : 'video';
  const nativeIdentity = 'framextv:' + v.id;
  return {
    identity: (type === 'movie' && movieAlias(nativeIdentity))
      || (type === 'series' && knownSeriesAliases.get(nativeIdentity)) || nativeIdentity,
    type,
    title: String(v.title || '').trim(),
    year: Number(v.year) || null,
    poster: v.poster || v.image || null,
    backdrop: v.backdrop || v.image || null,
    logo: null,
    match: null,
    maturity: null,
    durationMs: null,
    languages: null,
    genres: Array.isArray(v.genres) ? v.genres : [],
    addedAt: null,
    releasedAt: null,
    inCinemas: false,
    live: null,
    progress: null,
    overview: v.overview || null,
    rating: v.rating || null,
    sources: [],
  };
}

function mapMeta(raw, identity, hint) {
  if (!raw || raw.success === false) return null;
  const type = raw.type === 'tv' ? 'series' : raw.type === 'movie' ? 'movie' : (hint === 'series' ? 'series' : 'movie');
  return {
    identity,
    type,
    title: String(raw.title || '').trim(),
    year: Number(raw.year) || null,
    poster: raw.poster || null,
    backdrop: raw.backdrop || null,
    logo: null,
    match: null,
    maturity: null,
    durationMs: raw.runtime ? Number(raw.runtime) * 60000 : null,
    languages: raw.original_language ? [media.langOf(raw.original_language)] : null,
    genres: Array.isArray(raw.genres) ? raw.genres : [],
    addedAt: null,
    releasedAt: raw.release_date || null,
    inCinemas: false,
    live: null,
    progress: null,
    overview: raw.overview || null,
    rating: raw.rating || null,
    episodes: [],
    sources: [],
  };
}

function expectedImdbIdentity(key) {
  const parsed = parseStreamId(key);
  if (parsed.source === 'imdb') return parsed.base;
  return parsed.season == null ? movieAlias(parsed.base) : knownSeriesAliases.get(parsed.base);
}

function reportedImdbIdentity(raw) {
  const id = String(raw?.imdbId || '');
  return /^tt\d+$/.test(id) ? 'imdb:' + id : null;
}

function releaseLabel(source) {
  return String(source.title || source.name || '').trim();
}

function renditionKey(source) {
  return JSON.stringify([source.type, source.quality, source.server, releaseLabel(source)]);
}

function mapSources(raw, key, selectedProvider = null) {
  const out = [];
  const list = Array.isArray(raw && raw.sources) ? raw.sources : [];
  const expectedIdentity = expectedImdbIdentity(key);
  const confirmedIdentity = expectedIdentity && reportedImdbIdentity(raw) === expectedIdentity;
  list.forEach((s, index) => {
    if (!s || !s.url) return;
    const langs = langsFromText(String(s.quality || '') + ' ' + String(s.server || ''));
    const quality = qualityBand(s.quality);
    const label = [
      quality || String(s.quality || ''),
      langs.map(langName).join('/'),
      String(s.server || ''),
    ].filter(Boolean).join(' \u00b7 ') || 'Stream';
    out.push({
      provider: s.type === 'hls' ? 'hls' : 'direct',
      _addon: PROVIDER_ID,
      label,
      kind: s.type === 'hls' ? 'hls' : 'http',
      quality,
      sizeBytes: null,
      risk: null,
      audioOnly: false,
      _langs: langs,
      audioLangs: langs,
      _url: unwrapRelayUrl(s.url),
      _streamKey: key,
      _framexGroup: raw.provider || selectedProvider || null,
      ...(selectedProvider ? { _framexProvider: selectedProvider } : {}),
      _rawIndex: index,
      _renditionKey: renditionKey(s),
      // The displayed quality and server name (e.g. "Auto · Executioner I") do not name a release.
      // IMDb confirms the title, and the provider query addresses the exact season and episode.
      // The Hub still checks any explicit title or episode in the source's release label.
      ...(confirmedIdentity ? { _releaseLabel: releaseLabel(s) } : {}),
      audioTracks: [],
    });
  });
  return out;
}

async function findTvId(title, year) {
  const clean = String(title || '').trim();
  if (!clean) return null;
  const res = await api('/api/search', { query: clean });
  if (!res || res.success === false) return null;
  const results = Array.isArray(res.results) ? res.results : [];
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const wanted = norm(clean);
  const exact = results.filter((r) => r.type === 'tv' && norm(r.title) === wanted);
  if (!exact.length) return null;
  if (year) {
    const withYear = exact.find((r) => String(r.year) === String(year));
    if (withYear) return withYear.id;
  }
  return exact[0].id;
}

const streamSlot = (key, provider) => provider ? key + '/' + provider : key;

function cachedStream(key, provider = null) {
  const hit = streamCache.get(streamSlot(key, provider));
  return hit && Date.now() - hit.at < STREAM_TTL_MS ? hit.raw : null;
}

function alternateProviders(raw, key) {
  const expected = expectedImdbIdentity(key);
  if (!expected || reportedImdbIdentity(raw) !== expected) return [];
  const exactEpisode = parseStreamId(key).season != null;
  const maximum = exactEpisode ? MAX_EPISODE_ALTERNATES : MAX_ALTERNATES;
  const announced = Array.isArray(raw.alternates) ? raw.alternates : [];
  const backups = exactEpisode && BASE === DEFAULT_BASE ? EPISODE_PROVIDER_POOL : [];
  return [...new Set([...announced, ...backups].filter((provider) => typeof provider === 'string'
    && /^[a-z][a-z0-9_-]{0,29}$/.test(provider) && provider !== raw.provider))].slice(0, maximum);
}

function cachedSourcesForKey(key) {
  const primary = cachedStream(key);
  return [...mapSources(primary, key), ...alternateProviders(primary, key).flatMap((provider) =>
    mapSources(cachedStream(key, provider), key, provider))];
}

async function streamForKey(key, force = false, provider = null) {
  const parsed = parseStreamId(key);
  if (!parsed || !parsed.id) return null;
  const hit = cachedStream(key, provider);
  if (!force && hit) {
    return { raw: hit, key, type: parsed.season == null ? 'movie' : 'tv', season: parsed.season, episode: parsed.episode };
  }
  const type = parsed.season == null ? 'movie' : 'tv';
  let id = parsed.id;
  let season = parsed.season == null ? 1 : parsed.season;
  let episode = parsed.episode == null ? 1 : parsed.episode;
  if (parsed.source === 'imdb' && type === 'tv') {
    const info = titleCache.get(parsed.base);
    if (!info) return null;
    id = await findTvId(info.title, info.year);
    if (id == null) return null;
  }
  const params = { type, id, provider };
  if (type === 'tv') {
    params.season = season;
    params.episode = episode;
  }
  const slot = streamSlot(key, provider);
  let request = streamRequests.get(slot);
  if (!request) {
    const timeout = provider
      ? (type === 'tv' ? EPISODE_ALTERNATE_TIMEOUT_MS : ALTERNATE_TIMEOUT_MS)
      : undefined;
    request = api('/api/stream', params, timeout)
      .finally(() => streamRequests.delete(slot));
    streamRequests.set(slot, request);
  }
  const raw = await request;
  const expectedIdentity = expectedImdbIdentity(key);
  const reportedIdentity = reportedImdbIdentity(raw);
  if (provider ? (!expectedIdentity || reportedIdentity !== expectedIdentity || raw?.provider !== provider)
    : (expectedIdentity && reportedIdentity && expectedIdentity !== reportedIdentity)) return null;
  if (raw && raw.success !== false) {
    streamCache.set(slot, { raw, at: Date.now() });
    bounded(streamCache);
  }
  return { raw, key, type, season, episode };
}

async function streamForItem(item) {
  const spec = streamKeyForItem(item);
  if (!spec) return null;
  if (item.title) {
    titleCache.set(spec.base, { title: item.title, year: item.year, type: item.type });
    bounded(titleCache);
  }
  return streamForKey(spec.key, false);
}

function sourcesForItem(item) {
  const spec = streamKeyForItem(item);
  if (!spec) return [];
  if (item.title) {
    titleCache.set(spec.base, { title: item.title, year: item.year, type: item.type });
    bounded(titleCache);
  }
  const keys = [spec.key, spec.type === 'movie' && movieAlias(spec.key)].filter(Boolean);
  const sources = keys.flatMap(cachedSourcesForKey);
  if (sources.length) return sources;
  // `sources()` runs under a small cache budget. Fetch in the background and let the detail route's
  // `fetchStreams()` spend the real round trip.
  bgAsk(() => streamForItem(item), spec.key);
  return [];
}

async function fetchForKey(streamId) {
  const parsed = parseStreamId(streamId);
  if (!parsed || !parsed.id) return [];
  const got = await streamForKey(streamId);
  await Promise.allSettled(alternateProviders(got?.raw, streamId).map((provider) =>
    streamForKey(streamId, false, provider)));
  return cachedSourcesForKey(streamId);
}

async function fetchForIdentity(streamId) {
  const episode = parseStreamId(streamId);
  if (episode.season != null) {
    return fetchForKey(streamKeyForItem({ identity: streamId, type: 'series' }).key);
  }
  const alternate = movieAlias(streamId);
  if (!alternate) return fetchForKey(streamId);
  // Aliases can publish different playable renditions. Fetch them together and retain whatever
  // responds within the Hub's budget, including the numeric route when IMDb answers first.
  const keys = [alternate, streamId];
  const jobs = keys.map((key) => fetchForKey(key).catch(() => []));
  let timer;
  await Promise.race([
    Promise.all(jobs),
    new Promise((resolve) => { timer = setTimeout(resolve, 2400); }),
  ]);
  clearTimeout(timer);
  return keys.flatMap(cachedSourcesForKey);
}

async function metaForFramextv(id, hint) {
  const hasTv = hint === 'series' || hint === 'tv';
  const hasMovie = hint === 'movie';
  let raw = null;
  let wantType = hasTv ? 'series' : hasMovie ? 'movie' : null;
  if (hasTv) {
    raw = await api('/api/tv/' + encodeURIComponent(id));
  } else if (hasMovie) {
    raw = await api('/api/movies/' + encodeURIComponent(id));
  } else {
    raw = await api('/api/movies/' + encodeURIComponent(id));
    if (!raw || raw.success === false) raw = await api('/api/tv/' + encodeURIComponent(id));
  }
  if (!raw || raw.success === false) return null;
  const item = mapMeta(raw, 'framextv:' + id, wantType);
  titleCache.set('framextv:' + id, { title: item.title, year: item.year, type: item.type });
  bounded(titleCache);
  if (item.type === 'series') {
    const seasonList = Array.isArray(raw.seasons) ? raw.seasons : [];
    const episodes = [];
    await Promise.all(seasonList.map(async (season) => {
      const n = Number(season.season_number);
      if (!Number.isFinite(n) || n < 0) return;
      let detail = null;
      try { detail = await api('/api/tv/' + encodeURIComponent(id) + '/season/' + n); }
      catch (e) { return; }
      if (!detail || detail.success === false) return;
      for (const ep of (Array.isArray(detail.episodes) ? detail.episodes : [])) {
        episodes.push({
          season: Number(ep.season_number || n),
          episode: Number(ep.episode_number),
          title: ep.name || null,
          overview: ep.overview || null,
          airDate: ep.air_date || null,
          still: ep.still || null,
        });
      }
    }));
    item.episodes = episodes.sort((a, b) => (a.season - b.season) || (a.episode - b.episode));
  }
  return item;
}

async function catalogPage(catalogId, extra = {}) {
  const page = Math.max(1, Math.min(50, Number(extra.page) || 1));
  const limit = Number(extra.limit);
  const key = catalogId + ':' + page + ':' + String(extra.search || '');
  const hit = catalogCache.get(key);
  if (hit && Date.now() - hit.at < CATALOG_TTL_MS) {
    return catalogItems(hit.body, limit);
  }
  let path = '/api/trending';
  if (catalogId === 'framextv-movies') path = '/api/movies';
  else if (catalogId === 'framextv-tv') path = '/api/tv';
  else if (catalogId === 'framextv-search') path = '/api/search';
  else if (catalogId !== 'framextv-trending') return [];
  const params = { page };
  if (extra.search) params.query = String(extra.search);
  // The search endpoint answers 400 without a query, and the boot-time catalog warm-up asks every
  // mounted catalog exactly once — including this one. A warm-up with nothing to search is nothing
  // to ask: answer empty and keep the log clean for failures that mean something.
  if (catalogId === 'framextv-search' && !String(extra.search || '').trim()) return [];
  const res = await api(path, params);
  if (!res || res.success === false) return [];
  const results = Array.isArray(res.results) ? res.results : [];
  catalogCache.set(key, { body: results, at: Date.now() });
  bounded(catalogCache);
  return catalogItems(results, limit);
}

function catalogItems(results, limit) {
  const items = results.map(mapCatalogItem).filter(Boolean);
  return Number.isFinite(limit) ? items.slice(0, limit) : items;
}

function parseExpiry(url) {
  // Signed upstream links often carry their own expiry. If it is present, report it; otherwise leave
  // the field null rather than pretending a link lives forever.
  const m = /[?&]expires=(\d+)/i.exec(String(url || ''));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? (n > 1e12 ? n : n * 1000) : null;
}

async function play(identity, source, { cached = false } = {}) {
  const streamId = String((source && source._streamKey) || identity || '');
  const provider = source?._framexProvider || null;
  const got = await streamForKey(streamId, !cached, provider);
  if (!got || !got.raw) return null;
  const list = Array.isArray(got.raw.sources) ? got.raw.sources : [];
  let raw = source ? list.find((s) => s && unwrapRelayUrl(s.url) === source._url) : list[0];
  if (!raw && source?._renditionKey) {
    const matches = list.filter((s) => s && renditionKey(s) === source._renditionKey);
    if (matches.length === 1) raw = matches[0];
  }
  if (!raw && source && !source._renditionKey && Number.isInteger(source._rawIndex)) raw = list[source._rawIndex];
  if (!raw || !raw.url) return null;
  if (source && source._releaseLabel !== undefined) {
    const expectedIdentity = expectedImdbIdentity(streamId);
    if (!expectedIdentity || reportedImdbIdentity(got.raw) !== expectedIdentity) return null;
    if (releaseLabel(raw) !== source._releaseLabel) return null;
  }
  const directUrl = unwrapRelayUrl(raw.url);
  const expiresAt = parseExpiry(directUrl);
  if (cached && expiresAt && expiresAt <= Date.now() + 10000) return play(identity, source);
  return {
    url: directUrl,
    headers: {},
    kind: raw.type === 'hls' ? 'hls' : 'http',
    expiresAt,
  };
}

async function subtitles(identity, langs) {
  const got = await streamForKey(identity, false);
  if (!got || !got.raw) return [];
  const want = (Array.isArray(langs) ? langs : []).map((l) => media.langOf(l));
  // Lazy require: this provider must not pull the addon host's boot (files, registries) in at load.
  let sniffFn = null;
  let normalizeFn = null;
  try {
    const addonsCore = require('../core/addons');
    sniffFn = addonsCore && addonsCore.util && addonsCore.util.sniffSubtitleFormats;
    normalizeFn = addonsCore && addonsCore.util && addonsCore.util.normalizeSubtitleFormat;
  } catch (e) {
    sniffFn = null;
    normalizeFn = null;
  }
  const raw = [];
  for (const s of (Array.isArray(got.raw.subtitles) ? got.raw.subtitles : [])) {
    if (!s || !s.url) continue;
    const code = media.langOf(s.lang || s.language);
    if (want.length && !want.includes(code)) continue;
    const declared = normalizeFn ? normalizeFn(s.format) : null;
    raw.push({ s, code, declared });
  }
  if (!raw.length) return [];
  // The upstream `format` (or the missing one) is another addon's claim — the "Subtitles • English.vtt"
  // that serves SRT bytes. Sniff the file's opening bytes through the hub's pinned transport and let
  // that be the truth; when sniffing is undeterminable the honest upstream claim stands, and when
  // there is none the name carries no false extension and `format` stays absent.
  let sniffed = raw.map(() => null);
  try {
    if (typeof sniffFn === 'function') sniffed = await sniffFn(raw.map((e) => e.s.url));
  } catch (e) {
    sniffed = raw.map(() => null);
  }
  return raw.map((entry, i) => {
    const truth = sniffed[i] || entry.declared || null;
    const label = entry.s.label || 'Subtitles';
    const out = {
      id: PROVIDER_ID + ':' + got.key + ':' + (entry.s.label || entry.code),
      addon: PROVIDER_ID,
      lang: entry.code,
      name: truth ? label + '.' + truth : label,
      url: entry.s.url,
    };
    if (truth) out.format = truth;
    return out;
  });
}

module.exports = {
  id: PROVIDER_ID,
  name: 'FrameXTV aggregator',
  native: true,
  kind: 'video',
  priority: 50,

  async catalogs() {
    return [
      { id: 'framextv-trending', name: 'FrameXTV trending', extra: ['page'] },
      { id: 'framextv-movies', name: 'FrameXTV movies', extra: ['page'] },
      { id: 'framextv-tv', name: 'FrameXTV series', extra: ['page'] },
      { id: 'framextv-search', name: 'FrameXTV search', extra: ['search', 'page'] },
    ];
  },

  async catalog(catalogId, extra = {}) {
    return catalogPage(catalogId, extra);
  },

  async meta(identity, hint) {
    const s = String(identity || '');
    if (s.startsWith('framextv:')) {
      return metaForFramextv(s.slice('framextv:'.length), hint);
    }
    if (s.startsWith('imdb:') && hint !== 'series') {
      const id = s.slice('imdb:'.length);
      const raw = await api('/api/movies/' + encodeURIComponent(id));
      if (!raw || raw.success === false) return null;
      const item = mapMeta(raw, 'imdb:' + id, 'movie');
      if (raw.type === 'movie') rememberMovieAlias(raw.id, id);
      titleCache.set('imdb:' + id, { title: item.title, year: item.year, type: item.type });
      bounded(titleCache);
      return item;
    }
    return null;
  },

  /** Cache-only, because the source contribution budget is deliberately small. */
  async sources(item) {
    return sourcesForItem(item);
  },

  refreshStreamsOnResolve: true,
  // An exact TV episode can require the primary lookup followed by announced alternates in parallel.
  episodeStreamBudgetMs: EPISODE_STREAM_BUDGET_MS,

  async fetchStreams(streamId) {
    return fetchForIdentity(streamId);
  },

  async play(identity, source, options) {
    return play(identity, source, options);
  },

  async sourceTarget(identity, source) {
    if (source && source._url) return { url: source._url, headers: {} };
    return null;
  },

  async subtitles(identity, langs) {
    return subtitles(identity, langs);
  },

  stats() {
    return {
      id: PROVIDER_ID,
      name: 'FrameXTV aggregator',
      native: true,
      host: BASE,
      streamCache: streamCache.size,
      catalogCache: catalogCache.size,
    };
  },
};
