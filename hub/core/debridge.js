'use strict';
/*
 * core/debridge.js — the account-free speed path (wave 312).
 *
 * How FrameXTV does it (measured, not guessed): api.framextv.cc is a bespoke aggregator REST API
 * (no Stremio manifest: /manifest.json answers 404). It races roughly ten named scraper backends
 * (vidly, balloon, electro_dragon, musketeer, giant, barbarian_king, super_barbarian, archer_queen,
 * executioner, royal_champion), keeps the first working result, and reports the losers in `errors[]`.
 * Its streams are HLS from free scrapers, wrapped through Cloudflare Workers relays
 * (*.workers.dev carrying origin=/ref=/url= query parameters) that exist for CORS and referrer
 * dressing. No debrid account is involved anywhere in that path. The speed comes from breadth:
 * many free backends racing, plus a relay hop that can be skipped when the origin answers directly.
 *
 * This module brings the two account-free ideas the hub could reuse into the ranking pipeline.
 * Everything is configured by environment only; no personal information is ever stored here.
 * With no environment set, every function is a silent no-op and the hub behaves exactly as before.
 *
 *  1. Cached-hash intelligence. When DEBRIDGE_CACHE_URL points at any service able to answer
 *     "is this torrent's info hash already cached by a debrid account?" (a personal debrid.me
 *     bridge, a shared public instance, anything speaking JSON or plain text), the hub asks once
 *     per hash, remembers the answer (separate TTLs for hits and misses), enforces a per-minute
 *     lookup cap for quota protection, and stamps `_cacheKnown` on the source. The ranking rule
 *     lifts any copy whose hash is known-cached — including hashes a configured debrid account
 *     has resolved before (core/debrid.js positive cache), via `accountKnows()`.
 *
 *  2. Debrid-backed instance recognition. An installed add-on whose mount URL declares a debrid
 *     option segment (the existing convention `.../debrid=real-debrid:TOKEN/manifest.json`, or a
 *     bare `/debrid` segment, or an operator-declared hostname hint) is recognised by
 *     `isDebridBackedEntry()`. core/addons.js stamps `_addonDebridBacked` on its sources, and the
 *     ranking rule prefers them when the household's own copies are thin.
 *
 * Margin sizes live here and are read by the ranking rule, so tuning is an environment change:
 *   DEBRIDGE_CACHE_URL        URL template for the cached-hash service. Placeholders: {hash},
 *                             {HASH}, %s (first occurrence). Empty (default) disables the layer.
 *   DEBRIDGE_CACHE_TOKEN      Optional bearer token sent as `Authorization: Bearer <token>`.
 *   DEBRIDGE_CACHE_TIMEOUT_MS Per-request cap. Default 2500.
 *   DEBRIDGE_CACHE_TTL_MS     Memo TTL for a cached ("yes") answer. Default 600000 (10 min).
 *   DEBRIDGE_CACHE_MISS_TTL_MS Memo TTL for a miss ("no") answer. Default 180000 (3 min).
 *   DEBRIDGE_LOOKUPS_PER_MIN  Outbound lookup cap per minute. Default 60. 0 disables the cap.
 *   DEBRIDGE_CACHE_BONUS      Ranking margin for a known-cached hash. Default 420. 0 disables.
 *   DEBRIDGE_BACKED_BONUS     Ranking margin for a debrid-backed instance when local copies are
 *                             thin. Default 260. 0 disables.
 *   DEBRIDGE_BACKED_HINT      Comma-separated lowercase hostname substrings that mark an installed
 *                             add-on as debrid-backed even without a `debrid` URL segment.
 */

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const CONFIG = Object.freeze({
  cacheUrl: String(process.env.DEBRIDGE_CACHE_URL || '').trim(),
  cacheToken: String(process.env.DEBRIDGE_CACHE_TOKEN || '').trim(),
  timeoutMs: num(process.env.DEBRIDGE_CACHE_TIMEOUT_MS, 2500),
  hitTtlMs: num(process.env.DEBRIDGE_CACHE_TTL_MS, 600000),
  missTtlMs: num(process.env.DEBRIDGE_CACHE_MISS_TTL_MS, 180000),
  lookupsPerMin: num(process.env.DEBRIDGE_LOOKUPS_PER_MIN, 60),
  cacheBonus: num(process.env.DEBRIDGE_CACHE_BONUS, 420),
  backedBonus: num(process.env.DEBRIDGE_BACKED_BONUS, 260),
  backedHints: Object.freeze(String(process.env.DEBRIDGE_BACKED_HINT || '')
    .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)),
});

/** hash -> { at, hit }. Memoises both answers; the two TTLs differ on purpose. */
const memo = new Map();
let minuteStartedAt = 0;
let minuteCount = 0;

function enabled() {
  return Boolean(CONFIG.cacheUrl) && typeof fetch === 'function';
}

function cacheBonus() {
  return CONFIG.cacheBonus;
}

function backedBonus() {
  return CONFIG.backedBonus;
}

/** The info hash of a source, from whatever field carries it. Lowercase hex-40 or base32-32. */
function hashOfSource(source) {
  if (!source || typeof source !== 'object') return null;
  const torrent = source._torrent && typeof source._torrent === 'object' ? source._torrent : null;
  const direct = String(source.infoHash || source.hash || (torrent && torrent.infoHash) || '').trim().toLowerCase();
  if (/^[a-f0-9]{40}$/.test(direct)) return direct;
  if (/^[a-z2-7]{32}$/.test(direct)) return direct;
  const raw = String(source.magnet || (torrent && torrent.magnet) || source._url || source.url || source.link || '');
  const m = /btih:([a-f0-9]{40}|[a-z2-7]{32})/i.exec(raw);
  return m ? m[1].toLowerCase() : null;
}

/** Fill the configured template with the hash. Supported placeholders: {hash}, {HASH}, %s. */
function fillTemplate(template, hash) {
  let url = String(template || '');
  if (url.includes('{hash}')) return url.split('{hash}').join(hash);
  if (url.includes('{HASH}')) return url.split('{HASH}').join(hash.toUpperCase());
  if (url.includes('%s')) return url.replace('%s', encodeURIComponent(hash));
  return url;
}

/**
 * Read an answer from any reasonable body shape: plain "true"/"false", JSON booleans,
 * {cached: bool}, {result: "...cached..."}, {data: {cached: bool}}. Null means "unclear":
 * the caller must not memorise it, so the next press may ask again.
 */
function parseAnswer(text) {
  const body = String(text || '').trim();
  if (!body) return null;
  if (/^true\b/i.test(body)) return true;
  if (/^false\b/i.test(body)) return false;
  try {
    const json = JSON.parse(body);
    if (typeof json === 'boolean') return json;
    if (json && json.cached === true) return true;
    if (json && json.cached === false) return false;
    if (json && typeof json.result === 'string') {
      if (/cached/i.test(json.result) && !/uncached|not cached|missing/i.test(json.result)) return true;
      if (/uncached|not cached|missing/i.test(json.result)) return false;
    }
    if (json && json.data && typeof json.data === 'object') {
      if (json.data.cached === true) return true;
      if (json.data.cached === false) return false;
    }
  } catch (e) { /* not JSON: the plain-text answers above already had their chance */ }
  return null;
}

/**
 * Ask the configured service whether this hash is cached. Never throws, never blocks a play press:
 * an unreachable or unclear service yields `false` without poisoning the memo, so a temporary
 * outage simply means the next press tries again (bounded by the per-minute cap).
 */
async function lookupCached(hash) {
  const key = String(hash || '').trim().toLowerCase();
  if (!key || !enabled()) return false;
  const now = Date.now();
  const hit = memo.get(key);
  if (hit) {
    const ttl = hit.hit ? CONFIG.hitTtlMs : CONFIG.missTtlMs;
    if (now - hit.at < ttl) return hit.hit;
    memo.delete(key);
  }
  if (CONFIG.lookupsPerMin > 0) {
    if (now - minuteStartedAt >= 60000) { minuteStartedAt = now; minuteCount = 0; }
    if (minuteCount >= CONFIG.lookupsPerMin) return false; // quota spent for this minute; do not memorise
    minuteCount++;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(250, CONFIG.timeoutMs));
    if (timer.unref) timer.unref();
    const headers = { accept: 'application/json, text/plain;q=0.5' };
    if (CONFIG.cacheToken) headers.authorization = 'Bearer ' + CONFIG.cacheToken;
    const res = await fetch(fillTemplate(CONFIG.cacheUrl, key), { headers, signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return false; // an HTTP error is not a "no": leave the memo untouched
    const answer = parseAnswer(await res.text());
    if (answer === null) return false; // unclear body: retry on a later press
    memo.set(key, { at: Date.now(), hit: answer });
    return answer;
  } catch (e) {
    return false; // unreachable: the layer stays silent, the play press continues
  }
}

/**
 * Stamp `_cacheKnown` (true/false) on every source that carries an info hash, then return the
 * number of known-cached copies. Bounded concurrency; source lists are small, and the whole call
 * is fire-safe: a failure anywhere degrades to "no signal", never to a thrown error.
 */
async function decorateSources(sources) {
  if (!Array.isArray(sources) || !sources.length || !enabled()) return 0;
  const todo = [];
  for (const s of sources) {
    if (!s || typeof s !== 'object' || s._cacheKnown !== undefined) continue;
    const hash = hashOfSource(s);
    if (hash) todo.push([s, hash]);
  }
  if (!todo.length) return 0;
  const CONCURRENCY = 4;
  let hits = 0;
  let cursor = 0;
  const worker = async () => {
    while (cursor < todo.length) {
      const pair = todo[cursor];
      cursor++;
      const known = await lookupCached(pair[1]);
      pair[0]._cacheKnown = known;
      if (known) hits++;
    }
  };
  const workers = [];
  for (let i = 0; i < Math.min(CONCURRENCY, todo.length); i++) workers.push(worker());
  await Promise.all(workers);
  return hits;
}

/**
 * Does this installed add-on record declare a debrid backing? The mount-URL option convention
 * (`/debrid=real-debrid:TOKEN/...`) is the primary signal; `debridBacked: true` on the entry and
 * DEBRIDGE_BACKED_HINT hostname substrings are operator overrides. Deliberately neutral: a host
 * that merely contains the word elsewhere in its name is not enough.
 */
const DEBRID_PATH_SEGMENT = /(^|\/)debrid(=[^/]*)?(\/|$)/i;

function isDebridBackedMount(url) {
  const raw = String(url || '').trim();
  if (!raw) return false;
  let u;
  try { u = new URL(raw); } catch (e) { return false; }
  if (DEBRID_PATH_SEGMENT.test(u.pathname)) return true;
  if (u.searchParams.has('debrid')) return true;
  const host = u.hostname.toLowerCase();
  for (const hint of CONFIG.backedHints) {
    if (hint && host.includes(hint)) return true;
  }
  return false;
}

/** Accepts either an installed-store record ({ entry, native }) or a bare entry object. */
function isDebridBackedEntry(record) {
  if (!record || typeof record !== 'object') return false;
  const entry = record.entry && typeof record.entry === 'object' ? record.entry : record;
  if (entry.debridBacked === true) return true;
  return isDebridBackedMount(entry.url || entry.manifestUrl || '');
}

/**
 * True when a configured debrid CORE account (core/debrid.js) has already positively resolved
 * this magnet or hoster link. Lazy require keeps load order irrelevant; no account configured
 * means simply false.
 */
function accountKnows(source) {
  try {
    const debridCore = require('./debrid');
    return debridCore.ready() && typeof debridCore.knownCached === 'function'
      && debridCore.knownCached(source) === true;
  } catch (e) {
    return false;
  }
}

function stats() {
  return {
    enabled: enabled(),
    cacheUrlSet: Boolean(CONFIG.cacheUrl),
    tokenSet: Boolean(CONFIG.cacheToken),
    memoEntries: memo.size,
    lookupsPerMin: CONFIG.lookupsPerMin,
    cacheBonus: CONFIG.cacheBonus,
    backedBonus: CONFIG.backedBonus,
    backedHints: CONFIG.backedHints.slice(),
  };
}

module.exports = {
  id: 'debridge',
  enabled,
  decorateSources,
  lookupCached,
  hashOfSource,
  isDebridBackedMount,
  isDebridBackedEntry,
  accountKnows,
  cacheBonus,
  backedBonus,
  stats,
  // Test seams: the answer parser and template filler without any network involved.
  _parseAnswer: parseAnswer,
  _fillTemplate: fillTemplate,
};