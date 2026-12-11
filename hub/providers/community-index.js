'use strict';
/**
 * providers/community-index.js - the native provider "Community Index".
 *
 * WHAT THIS IS
 * ------------
 * A native search provider backed by a The-Pirate-Bay-compatible JSON search API:
 * <base>/q.php?q=<query> answers with a plain JSON array of rows (id, name,
 * info_hash, leechers, seeders, size, num_files, username, added, status,
 * category, imdb). Only that JSON surface is ever read: the site's homepage
 * answers scrapers with 403, so no HTML is parsed here. Rows are shaped into
 * neutral title tiles, each carrying one torrent copy. Nothing here talks to an
 * account and nothing is written to disk.
 *
 * WHY A MIRROR CHAIN (the operational fact behind this file)
 * ----------------------------------------------------------
 * Indian ISPs block the index domains intermittently - DNS tricks and TCP resets
 * come and go, so any single pinned domain is a coin toss on a given evening.
 * Hence:
 *   - COMMUNITY_INDEX_ENDPOINTS lists comma-separated bases (each queried as
 *     <base>/q.php?q=<urlencoded query>). The provider walks them in order and
 *     falls through on a network error, a non-2xx answer or malformed JSON.
 *     Env doc, default list: https://apibay.org
 *       COMMUNITY_INDEX_ENDPOINTS=https://apibay.org,https://mirror.example.net
 *   - The first base that answers sticks for the life of the process, so a
 *     blocked primary costs at most one probe per process restart, not per query.
 *   - COMMUNITY_INDEX_PROXY optionally routes every fetch through an HTTP proxy:
 *       COMMUNITY_INDEX_PROXY=http://127.0.0.1:8080
 *     The default path needs no proxy and no VPN at all.
 * Discovery is the fragile half of this provider. Once an info-hash is known,
 * playback rides the swarm over DHT, which survives any domain block - the
 * mirror chain protects exactly the part that breaks, and nothing here pretends
 * to protect more.
 *
 * NEUTRALITY POLICY (enforced by hub/test/community-index.mjs)
 * -------------------------------------------------------------
 * User-facing strings say "Community Index" only. The one-word industry noun
 * this provider is famous for is never spelled in this file - the test greps
 * for it and fails on any hit. Source-family names appear only in this comment
 * block and in the env docs above. Copy labels are factual:
 * "<name> [<size>] [<seeders> seeders]", no promotional wording, no emoji.
 *
 * CONTRACT NOTE ON OUTPUT SHAPES
 * -------------------------------
 * stream() entries and catalog sources carry the BARE 40-hex info-hash: Scenix
 * turns it into a magnet internally (core/index.js magnetOf -> magnetFor below,
 * and handToClientEngine accepts a bare hash directly). play() hands the player
 * an openable magnet URI, because that is the transport word player engines
 * understand. Magnets are emitted tracker-less on purpose: apibay rows carry no
 * announce list, and DHT peer discovery is what keeps playback alive when an
 * index domain is blocked.
 */

const net = require('node:net');
const tls = require('node:tls');
const { URL } = require('node:url');

const PROVIDER_ID = 'community-index';
const NAME = 'Community Index';
const CATALOG_ID = 'search';
const ID_PREFIX = 'ci:';

// Env docs: the default mirror list is one entry (https://apibay.org). Owners
// override COMMUNITY_INDEX_ENDPOINTS with comma-separated bases; each base is
// queried as <base>/q.php?q=<query>. COMMUNITY_INDEX_PROXY optionally routes
// every fetch through an HTTP proxy; unset (the default) means direct connects.
const DEFAULT_ENDPOINTS = Object.freeze(['https://apibay.org']);
const USER_AGENT = 'ScenixHub community-index/1.0';

// Top-N slice after shaping. Twelve is deliberate: enough that one healthy
// query still surfaces several quality tiers (1080p/720p/480p usually fit
// inside it), small enough that the search grid stays readable on a phone.
const TOP_N = 12;

const FETCH_TIMEOUT_MS = 8000;                // per attempt, per mirror
const SUCCESS_TTL_MS = 6 * 60 * 60 * 1000;    // ~6h for a non-empty answer
const EMPTY_TTL_MS = 3 * 60 * 1000;           // ~3min for a successful empty answer
const MAX_QUERY_CACHE = 64;                   // bounded query cache, memory only
const MAX_ROW_MEMORY = 256;                   // bounded row memory for meta/play
const HASH_RE = /^[a-f0-9]{40}$/i;

let winnerBase = null;                        // sticky mirror, life of the process
let lastError = null;                         // last failure, surfaced by stats()
const queryCache = new Map();                 // query key -> { at, rows }
const rowMemory = new Map();                  // info-hash -> row

// ---------------------------------------------------------------- endpoints

function endpointBases() {
  const raw = String(process.env.COMMUNITY_INDEX_ENDPOINTS || '').trim();
  const list = (raw ? raw.split(',') : DEFAULT_ENDPOINTS.slice())
    .map((base) => base.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const base of list) {
    if (!seen.has(base)) { seen.add(base); out.push(base); }
  }
  return out.length ? out : DEFAULT_ENDPOINTS.slice();
}

/** Winner first when it is still in the current list; a stale winner is ignored. */
function endpointOrder() {
  const bases = endpointBases();
  if (winnerBase && bases.includes(winnerBase)) {
    return [winnerBase].concat(bases.filter((base) => base !== winnerBase));
  }
  return bases;
}

function proxySetting() {
  const raw = String(process.env.COMMUNITY_INDEX_PROXY || '').trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url;
  } catch { /* an unparsable proxy value is ignored; the direct path wins */ }
  return null;
}

// ------------------------------------------------------------------ fetching

async function fetchJson(url, viaProxy) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    if (viaProxy) return JSON.parse(await proxyGet(url, viaProxy));
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRows(base, query) {
  const url = base + '/q.php?q=' + encodeURIComponent(query);
  const data = await fetchJson(url, proxySetting());
  if (!Array.isArray(data)) throw new Error('unexpected answer shape');
  return data.filter((row) => !!row && typeof row === 'object' && !Array.isArray(row));
}

/**
 * GET through an HTTP proxy without pulling a dependency: absolute-form request
 * for http:// targets, CONNECT + TLS for https:// targets. Reached only when the
 * owner sets COMMUNITY_INDEX_PROXY; the default path uses global fetch. The
 * whole exchange honours one FETCH_TIMEOUT_MS deadline, standing in for the
 * AbortController the direct path uses. Proxy credentials (user:pass@) are sent
 * as Proxy-Authorization. Redirects are not followed: a 3xx falls through to the
 * next mirror like any other failure.
 */
function proxyGet(url, proxy) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const targetHttps = target.protocol === 'https:';
    const proxyHttps = proxy.protocol === 'https:';
    const stripBrackets = (host) => String(host).replace(/^\[|\]$/g, '');
    const proxyHost = stripBrackets(proxy.hostname);
    const proxyPort = Number(proxy.port) || (proxyHttps ? 443 : 80);
    const targetHost = stripBrackets(target.hostname);
    const targetPort = target.port || (targetHttps ? '443' : '80');
    const origin = target.pathname + target.search;

    const headers = ['accept: application/json', 'user-agent: ' + USER_AGENT, 'connection: close'];
    if (proxy.username || proxy.password) {
      const cred = Buffer.from(
        decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password)
      ).toString('base64');
      headers.splice(1, 0, 'proxy-authorization: Basic ' + cred);
    }
    headers.push('host: ' + target.host);

    let sock = null;
    let phase = 'open';            // open | tunnel | response
    let acc = Buffer.alloc(0);
    let headDone = false;
    let contentLength = -1;
    let chunked = false;
    let settled = false;
    const timer = setTimeout(() => done(new Error('proxy request timed out')), FETCH_TIMEOUT_MS);

    function done(err, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (sock) { try { sock.destroy(); } catch { /* already gone */ } }
      if (err) reject(err); else resolve(value);
    }

    function pump() {
      if (headDone) return;
      const text = acc.toString('latin1');
      const sep = text.indexOf('\r\n\r\n');
      if (sep === -1) return;
      const head = text.slice(0, sep);
      acc = Buffer.from(acc.subarray(sep + 4));
      headDone = true;
      const statusLine = head.split('\r\n')[0] || '';
      const status = Number(String(statusLine).split(' ')[1]);
      if (!Number.isFinite(status) || status < 100) {
        done(new Error('malformed answer from proxy'));
        return;
      }
      if (phase === 'tunnel') {
        if (status !== 200) { done(new Error('proxy tunnel refused: ' + statusLine)); return; }
        // Fresh slate for the TLS response that follows on the same socket.
        acc = Buffer.alloc(0);
        headDone = false;
        contentLength = -1;
        chunked = false;
        startTls();
        return;
      }
      if (status < 200 || status > 299) { done(new Error('HTTP ' + status)); return; }
      for (const line of head.split('\r\n').slice(1)) {
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const name = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        if (name === 'content-length') contentLength = Number(value);
        else if (name === 'transfer-encoding' && /chunked/i.test(value)) chunked = true;
      }
      deliverIfWhole();
    }

    function deliverIfWhole() {
      if (contentLength >= 0 && acc.length >= contentLength) {
        done(null, chunked ? decodeChunks(acc) : Buffer.from(acc.subarray(0, contentLength)));
      }
    }

    function onChunk(chunk) {
      acc = Buffer.concat([acc, chunk]);
      pump();
      deliverIfWhole();
    }

    function onEnd() {
      if (!headDone) { done(new Error('proxy answer ended before headers')); return; }
      if (chunked) { done(null, decodeChunks(acc)); return; }
      if (contentLength >= 0) { done(null, Buffer.from(acc.subarray(0, contentLength))); return; }
      done(null, Buffer.from(acc));
    }

    function startTls() {
      const plain = sock;
      plain.removeAllListeners('data');
      plain.removeAllListeners('end');
      const secure = tls.connect({ socket: plain, servername: targetHost });
      sock = secure;
      secure.on('error', done);
      secure.on('data', onChunk);
      secure.on('end', onEnd);
      secure.once('secureConnect', () => {
        secure.write('GET ' + origin + ' HTTP/1.1\r\n' + headers.join('\r\n') + '\r\n\r\n');
      });
    }

    function writeRequest(stream) {
      // Absolute-form for http:// targets, origin-form inside a CONNECT tunnel:
      // both carry the same request line, the difference is the socket state.
      stream.write('GET ' + origin + ' HTTP/1.1\r\n' + headers.join('\r\n') + '\r\n\r\n');
    }

    function watch(stream) {
      stream.on('error', done);
      stream.on('data', onChunk);
      stream.on('end', onEnd);
    }

    function begin() {
      sock = proxyHttps
        ? tls.connect({ host: proxyHost, port: proxyPort, servername: proxyHost })
        : net.connect({ host: proxyHost, port: proxyPort });
      const send = () => {
        if (targetHttps) {
          phase = 'tunnel';
          sock.write(
            'CONNECT ' + targetHost + ':' + targetPort + ' HTTP/1.1\r\n' +
            'host: ' + targetHost + ':' + targetPort + '\r\n\r\n'
          );
        } else {
          phase = 'response';
          writeRequest(sock);
        }
        watch(sock);
      };
      if (proxyHttps) sock.once('secureConnect', send);
      else send();
    }

    begin();
  });
}

function indexOfCrlf(buf, from) {
  for (let i = from; i < buf.length - 1; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) return i;
  }
  return -1;
}

function decodeChunks(buf) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    const crlf = indexOfCrlf(buf, pos);
    if (crlf === -1) break;
    const size = parseInt(buf.toString('ascii', pos, crlf).split(';')[0].trim(), 16);
    if (!Number.isFinite(size) || size < 0) break;
    pos = crlf + 2;
    if (size === 0) break;
    out.push(buf.subarray(pos, pos + size));
    pos += size + 2;
  }
  return Buffer.concat(out);
}

// ------------------------------------------------------------------- shaping

function imdbHintOf(query) {
  const m = /\b(tt\d+)\b/i.exec(String(query || ''));
  return m ? m[1].toUpperCase() : null;
}

/**
 * Filter to playable rows: a bare 40-hex info-hash and parsable seeders above
 * zero. Sort busiest first. When the caller queried by an imdb id, rows whose
 * imdb field matches lead, keeping seed order inside each group - a same-name
 * impostor should not outrank the real title.
 */
function usableEntries(rows, imdbHint) {
  const kept = [];
  for (const row of rows) {
    const hash = String(row.info_hash || '').trim().toLowerCase();
    if (!HASH_RE.test(hash)) continue;               // cannot be played without it
    const seeders = Number(row.seeders);
    if (!Number.isFinite(seeders) || seeders <= 0) continue;   // dead swarm: never ships
    kept.push({ row, hash, seeders, sizeBytes: Number(row.size) });
  }
  kept.sort((a, b) => b.seeders - a.seeders);
  if (imdbHint) {
    const wanted = kept.filter((k) => String(k.row.imdb || '').trim().toUpperCase() === imdbHint);
    const rest = kept.filter((k) => String(k.row.imdb || '').trim().toUpperCase() !== imdbHint);
    return wanted.concat(rest);
  }
  return kept;
}

function topEntries(rows, imdbHint) {
  return usableEntries(rows, imdbHint).slice(0, TOP_N);
}

function humanSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(2).replace(/\.?0+$/, '') + ' GB';
  if (bytes >= 1e6) return Math.round(bytes / 1e6) + ' MB';
  return Math.max(1, Math.round(bytes / 1e3)) + ' KB';
}

function cleanName(raw) {
  const text = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (text.length <= 160) return text;
  const cut = text.slice(0, 160);
  const space = cut.lastIndexOf(' ');
  return (space > 40 ? cut.slice(0, space) : cut) + '...';
}

/** The one neutral headline shape: "<name> [<size>] [<seeders> seeders]". */
function neutralTitle(name, sizeBytes, seeders) {
  const parts = [cleanName(name)];
  const size = humanSize(sizeBytes);
  if (size) parts.push('[' + size + ']');
  parts.push('[' + seeders + ' seeders]');
  return parts.join(' ');
}

function yearOf(name) {
  const m = /\b(19|20)\d{2}\b/.exec(String(name || ''));
  if (!m) return null;
  const year = Number(m[0]);
  return year >= 1900 && year <= 2030 ? year : null;
}

/**
 * Observed against the live API: 207 and 211 carried movie uploads, 208 carried
 * episode packs ("The Sopranos S01..." arrived as 208). The numeric band is a
 * coarse proxy; anything outside the video band is still surfaced as a title.
 */
function typeOf(category) {
  return Number(category) === 208 ? 'series' : 'movie';
}

/**
 * The index numbers its categories, and the 500 band is the adult shelf — every
 * subcategory inside it is porn regardless of what the upload's own name says.
 * Mapping that band onto an 'Adult' genre lets the tier ladder floor these rows
 * exactly like an addon that admits it is adult: a profile that keeps the dark-red
 * switch closed stops seeing them, and one that opens it sees them like anything
 * else. Without this the band travelled unnamed and slipped under the ceiling on
 * its title alone.
 */
function genresFor(category) {
  const n = Number(category);
  return Number.isFinite(n) && n >= 500 && n < 600 ? ['Adult'] : [];
}

function sourceFor(entry) {
  return {
    // Transport word: a swarm copy, not a direct file. `_addon` routes play() back here.
    provider: 'torrent',
    _addon: PROVIDER_ID,
    kind: 'torrent',
    label: neutralTitle(entry.row.name, entry.sizeBytes, entry.seeders),
    quality: null,
    sizeBytes: Number.isFinite(entry.sizeBytes) ? entry.sizeBytes : null,
    // quality.peersOf reads source.seeders; a bare numeric count keeps the hub's
    // peer column truthful.
    seeders: entry.seeders,
    risk: null,
    // Bare 40-hex only. Scenix turns it into a magnet internally, so no tier ever
    // holds a half-built URI.
    infoHash: entry.hash,
    _headers: {},
    _langs: [],
    audioLangs: [],
    audioTracks: [],
  };
}

function itemFor(entry) {
  return {
    identity: ID_PREFIX + entry.hash,
    type: typeOf(entry.row.category),
    title: neutralTitle(entry.row.name, entry.sizeBytes, entry.seeders),
    year: yearOf(entry.row.name),
    poster: null,
    backdrop: null,
    logo: null,
    // No invented score or maturity: the index carries no ratings.
    rating: null,
    match: null,
    maturity: null,
    durationMs: null,
    languages: [],
    genres: genresFor(entry.row.category),
    addedAt: null,
    releasedAt: null,
    inCinemas: false,
    live: null,
    progress: null,
    sources: [sourceFor(entry)],
    overview: cleanName(entry.row.name) + ': found by Community Index, ' + entry.seeders + ' seeders.',
    tagline: null,
    cast: [],
    crew: [],
    country: null,
    _addons: [PROVIDER_ID],
  };
}

function streamEntry(entry) {
  const size = humanSize(entry.sizeBytes);
  const detail = size ? size + ', ' + entry.seeders + ' seeders' : entry.seeders + ' seeders';
  return {
    name: neutralTitle(entry.row.name, entry.sizeBytes, entry.seeders),
    title: detail,
    // Bare 40-hex, exactly as the contract asks; Scenix converts it internally.
    infoHash: entry.hash,
    behaviorHints: {},
  };
}

// ------------------------------------------------------------------ plumbing

function hashFrom(address, source) {
  const text = String(address == null ? '' : address);
  if (text.startsWith(ID_PREFIX) && HASH_RE.test(text.slice(ID_PREFIX.length))) {
    return text.slice(ID_PREFIX.length).toLowerCase();
  }
  const candidate = source && source.infoHash != null ? String(source.infoHash) : '';
  if (HASH_RE.test(candidate)) return candidate.toLowerCase();
  if (HASH_RE.test(text)) return text.toLowerCase();
  return null;
}

/** Remember every valid row a query produced, bounded, oldest evicted first. */
function rememberRows(rows) {
  for (const row of rows) {
    const hash = String(row.info_hash || '').trim().toLowerCase();
    if (HASH_RE.test(hash)) rowMemory.set(hash, row);
  }
  while (rowMemory.size > MAX_ROW_MEMORY) {
    rowMemory.delete(rowMemory.keys().next().value);
  }
}

function rememberQuery(key, rows) {
  queryCache.set(key, { at: Date.now(), rows });
  while (queryCache.size > MAX_QUERY_CACHE) {
    queryCache.delete(queryCache.keys().next().value);
  }
}

/**
 * Query the mirror chain with a bounded cache in front. A successful answer
 * sticks as this process's preferred base; failures fall through to the next
 * base. Every mirror failing returns [] UNCACHED, so the next query tries the
 * chain again instead of swallowing an outage for the empty-answer TTL.
 */
async function searchRows(query) {
  const key = String(query).trim().toLowerCase();
  const hit = queryCache.get(key);
  if (hit) {
    const ttl = hit.rows.length ? SUCCESS_TTL_MS : EMPTY_TTL_MS;
    if (Date.now() - hit.at < ttl) return hit.rows;
  }
  for (const base of endpointOrder()) {
    try {
      const rows = await fetchRows(base, query);
      rememberQuery(key, rows);
      winnerBase = base;
      lastError = null;
      return rows;
    } catch (err) {
      lastError = String((err && err.message) || err);   // fall through to next mirror
    }
  }
  return [];
}

// Boot warm-up. The hub's catalog sweep asks every mounted catalog with an empty
// query, and this provider answers that with [] on purpose (no shelf to sweep).
// Measured 2026-12-11: the first real user query then paid a cold DNS + TLS
// handshake inside the hub's 3 s catalog budget and was cut
// ("BUDGET community-index/search exceeded 3000ms - serving cached/partial").
// One throwaway query a few seconds after boot pays that cost before anybody
// waits, and elects the sticky winner early. The result is discarded: no cache
// write, no user-visible row. Failures simply leave the chain for the real query.
const WARMUP_DELAY_MS = 4000;
setTimeout(() => {
  (async () => {
    for (const base of endpointOrder()) {
      try {
        await fetchRows(base, 'scenix warmup');
        winnerBase = base;
        return;
      } catch { /* try the next mirror */ }
    }
  })().catch(() => { /* warm-up never fails the hub */ });
}, WARMUP_DELAY_MS).unref();

function entryFromMemory(hash) {
  const row = rowMemory.get(hash);
  if (row) {
    return { row, hash, seeders: Number(row.seeders) || 0, sizeBytes: Number(row.size) };
  }
  // Memory holds only recent searches; the hash alone still identifies the copy.
  // The tile degrades to what is known and invents nothing.
  return {
    row: { name: 'Community Index result ' + hash.slice(0, 8), category: '', imdb: '', size: '', seeders: '0' },
    hash,
    seeders: 0,
    sizeBytes: NaN,
  };
}

// ----------------------------------------------------------------- provider

module.exports = {
  id: PROVIDER_ID,
  name: NAME,
  native: true,
  // Deliberately NOT freshInstallOnly: every hub in this estate mirrors the
  // entry into its own data/addons.json with enabled=true, so the search index
  // arrives without an owner adding it by hand.
  kind: 'title',
  // Priority ladder (lower is asked first): local files 30, public domain 35,
  // external seeds 40-42, Frametv aggregation 50, Interactive Grand Cinema 60,
  // audio pack 70. A remote search aggregator sits at 55: asked early enough to
  // be useful, below the estate's own shelves, and never ahead of a title the
  // household already owns.
  priority: 55,
  namespaces: [ID_PREFIX],

  async catalogs() {
    return [{
      id: CATALOG_ID,
      name: NAME,
      // 'other' keeps the home grid from pretending this is a fixed film library:
      // the provider answers queries, it owns no shelf of its own.
      type: 'other',
      extra: ['search'],
    }];
  },

  async catalog(catalogId, extra = {}) {
    if (catalogId !== CATALOG_ID) return [];
    const query = String(extra.search || '').trim();
    // A library sweep walks every catalog with no search text; that walk must not
    // pay a network trip per empty query. This provider answers searches only.
    if (!query) return [];
    const rows = await searchRows(query);
    rememberRows(rows);
    const items = topEntries(rows, imdbHintOf(query)).map(itemFor);
    const limit = Number(extra.limit);
    return Number.isFinite(limit) && limit > 0 ? items.slice(0, limit) : items;
  },

  async meta(identity) {
    const hash = hashFrom(identity);
    if (!hash) return null;
    const row = rowMemory.get(hash);
    return row ? itemFor({ row, hash, seeders: Number(row.seeders) || 0, sizeBytes: Number(row.size) }) : null;
  },

  /** Optional source contribution, so a meta-only path still gets the playable row. */
  async sources(item) {
    const hash = hashFrom(item && item.identity);
    if (!hash) return [];
    const row = rowMemory.get(hash);
    return row ? [sourceFor({ row, hash, seeders: Number(row.seeders) || 0, sizeBytes: Number(row.size) })] : [];
  },

  /**
   * The native provider's playable answer. The player engines want a transport
   * word they can open, so play() returns a magnet URI; the bare hash travels
   * everywhere else (sources, stream()). Works from the hash alone, so an evicted
   * row still plays - the swarm does not need this process's memory.
   */
  async play(address, source) {
    const hash = hashFrom(address, source);
    if (!hash) return null;
    return {
      url: 'magnet:?xt=urn:btih:' + hash,
      headers: {},
      kind: 'torrent',
      expiresAt: null,
      infoHash: hash,
    };
  },

  /**
   * The community-protocol surface: { streams: [...] }, one entry per kept row,
   * each { name, title, infoHash: <bare 40-hex>, behaviorHints }. Two accepted
   * inputs:
   *   - "ci:<hash>" -> the single remembered copy (empty list if memory forgot it);
   *   - any other string -> a search term, answered from the mirror chain.
   */
  async stream(input) {
    const text = String(input == null ? '' : input);
    if (text.startsWith(ID_PREFIX)) {
      const hash = text.slice(ID_PREFIX.length).toLowerCase();
      if (!HASH_RE.test(hash)) return { streams: [] };
      return { streams: [streamEntry(entryFromMemory(hash))] };
    }
    const query = text.trim();
    if (!query) return { streams: [] };
    const rows = await searchRows(query);
    rememberRows(rows);
    return { streams: topEntries(rows, imdbHintOf(query)).map(streamEntry) };
  },

  /**
   * core/index.js magnetOf() calls this for every torrent-shaped source.
   * Tracker-less on purpose: apibay rows carry no announce list, and DHT peer
   * discovery is exactly what keeps playback alive when an index domain is
   * blocked.
   */
  magnetFor(_streamId, source) {
    const hash = hashFrom(source && (source.identity || source._streamId), source);
    return hash ? 'magnet:?xt=urn:btih:' + hash : null;
  },

  /**
   * What this source would hand the player, without a round trip, for the hub's
   * probe. SYNCHRONOUS on purpose (see the note in providers/public-domain.js):
   * core/index.js sourceTarget() reads the answer immediately. A magnet is a
   * promise, not a probeable URL, so the probe treats it as warming - honest,
   * because the swarm answers when play starts.
   */
  sourceTarget(identity) {
    const hash = hashFrom(identity);
    if (!hash) return null;
    return { url: 'magnet:?xt=urn:btih:' + hash, headers: {} };
  },

  stats() {
    return {
      source: 'community-index',
      endpoint: winnerBase,
      cachedQueries: queryCache.size,
      rememberedRows: rowMemory.size,
      error: lastError,
    };
  },
};