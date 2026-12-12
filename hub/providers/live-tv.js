'use strict';
/*
 * providers/live-tv.js — free-to-air TV from one M3U playlist the owner chose.
 *
 * The playlist is a setting (`settings.live`), not a constant: which country's channels a hub shows is
 * the household's business, and a build that answers it for them ships a stranger a row of channels in
 * a language nobody in the house watches. The parsing, the per-language allow-list, the channel ids
 * (`inlive___…`) and the sort order (lightest quality first for a name, so the default pick survives a
 * Wi-Fi dip) came over from the old single-file addon unchanged, and so do the legacy compat routes it
 * serves (manifest.json, /catalog/, /meta/, /stream/), which keep the TV's installed addon working.
 *
 * On top of that it speaks the hub provider contract: catalog()/meta()/play() return §1 items with one
 * tile per channel *name* and one `sources[]` entry per quality variant.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const liveHealth = require('../core/live-health');
const guide = require('../core/guide');
const settings = require('../core/settings');

const PROVIDER_ID = 'live-tv';
/**
 * The playlist this hub turns into a live-TV row: the owner's `settings.live.playlist`. It ships empty,
 * because "which country's TV" is a household question — a build that answers it with India's playlist
 * gives everyone else an empty row they cannot explain. No playlist, no live TV: the provider says so in
 * health rather than serving somebody else's line-up.
 */
function playlistUrl() {
  return String((settings.get().live || {}).playlist || '').trim();
}
/** The languages this hub allows, from the owner's setting. Empty means the language filter is off. */
function allowLanguages() {
  return settings.languages();
}
const CATALOG_ID = 'in_live';
const KIDS_CATALOG_ID = 'in_kids';
// Groups that are safe for a kids profile. This is an allow-list, not a genre filter: a channel only
// reaches the kids catalog if its iptv-org group is explicitly safe.
const KIDS_GROUPS = ['Kids', 'Education', 'Animation', 'Children'];
// Channels that sit in a kids group but are not for small children. Deny-list on top of the
// allow-list above, so the kids catalog stays something you can hand a child.
const KIDS_BLOCK = (process.env.KIDS_BLOCK || 'Animax,MediBizTV,BVG,Vyas,DD Kisan,Unique TV')
  .split(',').map((s) => s.trim()).filter(Boolean);
// Language allow-list. iptv-org publishes a playlist per language, so a channel is kept only if its
// stream appears in one of these. The list is the hub's own setting; empty turns the filter off.
const LANG_NAMES = {
  hin: 'Hindi', eng: 'English', pan: 'Punjabi', tam: 'Tamil', tel: 'Telugu', mal: 'Malayalam',
  kan: 'Kannada', ben: 'Bengali', mar: 'Marathi', urd: 'Urdu', guj: 'Gujarati', rus: 'Russian',
  spa: 'Spanish', por: 'Portuguese', fre: 'French', fra: 'French', ger: 'German', ita: 'Italian',
  jpn: 'Japanese', kor: 'Korean', chi: 'Chinese', zho: 'Chinese', ara: 'Arabic', tur: 'Turkish',
};
const ID_PREFIX = 'inlive___';
const REFRESH_MS = 6 * 60 * 60 * 1000; // playlist re-fetch every 6 h
// A playlist that failed to fetch used to wait six hours for its next try, and on a fresh start there
// was nothing to fall back on: one DNS blip during boot (`getaddrinfo ENOTFOUND iptv-org.github.io`)
// left the Live TV tab empty for the rest of the evening. So a failure retries on a short ladder, and
// the last good playlist is kept on disk and parsed back if the network cannot produce a new one.
const RETRY_STEPS_MS = [30000, 2 * 60000, 10 * 60000, 60 * 60000];
const PLAYLIST_CACHE_FILE = process.env.LIVE_PLAYLIST_FILE
  || path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'live-playlist.json');
// A feed can go down inside an evening, so health is re-checked far more often than the playlist.
const HEALTH_REFRESH_MS = Number(process.env.LIVE_HEALTH_REFRESH_MS || 30 * 60 * 1000);
const UA = 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 ScenixHub/1.0';

let allChannels = []; // everything the playlist published, including what the owner switched off
let channels = []; // the selected list the rest of the hub sees: {id, name, group, groups, logo, url, quality, langs, langCodes}
let loading = null;
let lastFetch = 0;
let lastPlaylistUrl = ''; // what the last successful fetch actually pulled, so changing it takes effect
let listFetchedAt = 0; // when the list now in memory was actually read from the playlist host
let fromDisk = false; // true when that list came off this box's disk rather than over the network
let lastError = null;
let failureStreak = 0;
let retryTimer = null;
const log = (...a) => console.log(new Date().toISOString(), ...a);

// The addons transport: every host resolved to a public address before a socket opens, the validated
// answer pinned into the connect, redirects bounded and each hop re-validated. A playlist URL or a
// mirror probe must never become a way to reach this hub's loopback or LAN. An operator whose IPTV
// lives on their own LAN can still open it with ADDON_ALLOW_PRIVATE=1.
const addonsTransport = require('../core/addons').util;
const MAX_BODY_BYTES = 2 * 1024 * 1024; // mirrors core/addons.js ADDON_MAX_BODY_BYTES
const MANIFEST_HEAD_BYTES = 24000; // a live manifest declares itself in its first lines

function get(url, timeoutMs = 20000) {
  // getStream follows redirects internally (bounded, per-hop validated), so the old self-recursion —
  // a playlist host answering a redirect loop could recurse for ever — is gone with it.
  return addonsTransport.getStream(url, { timeoutMs, headers: { 'User-Agent': UA } }).then(({ statusCode, response }) => {
    if (statusCode !== 200) {
      response.resume();
      throw new Error('HTTP ' + statusCode + ' for ' + url);
    }
    return new Promise((resolve, reject) => {
      let body = '';
      // The request timer covered body stalls too in the old code; keep one here.
      const stall = setTimeout(() => response.destroy(new Error('timeout')), timeoutMs);
      if (stall.unref) stall.unref();
      response.setEncoding('utf8');
      response.on('data', (c) => {
        body += c;
        if (body.length > MAX_BODY_BYTES) {
          // Kill the stream the moment the cap is passed; a giant (or malicious) playlist must not be
          // able to hold this hub's memory.
          response.destroy(new Error('playlist response exceeded size limit'));
        }
      });
      response.on('error', (e) => { clearTimeout(stall); reject(e); });
      response.on('end', () => { clearTimeout(stall); resolve(body); });
    });
  });
}

/**
 * Is this feed real? Checking only the master manifest is not enough: several feeds in this box's
 * playlist answer `200` for the master and then 404 every media playlist inside it, so the wall said
 * "working", the app opened the channel, and ExoPlayer sat on a black screen. So: fetch the manifest,
 * then reach one level deeper (a variant's playlist, or a media playlist's first segment) and require
 * that to answer too. Redirects count; two round-trips is the budget a channel change can afford.
 *
 * Every probe rides the addons public-address transport, so a channel pointing at the hub's loopback
 * or LAN is simply dead, with no timing difference a caller could read. A feed the transport refuses
 * ("not a public address") resolves false, never throws — a blocked channel costs nothing more.
 */
function feedAlive(url, headers, timeoutMs = 3500) {
  const isM3U8 = /\.m3u8(\?|$)/i.test(url);
  const probe = (target) => addonsTransport.getStream(target, {
    timeoutMs,
    headers: Object.assign({ Range: 'bytes=0-0' }, headers || {}),
  }).then(({ statusCode, response }) => {
    response.resume();
    return statusCode === 200 || statusCode === 206;
  }).catch(() => false);
  if (!isM3U8) return probe(url);
  return addonsTransport.getStream(url, { timeoutMs, headers: headers || {} }).then(({ statusCode, response }) => {
    if (statusCode !== 200) {
      response.resume();
      return false;
    }
    return new Promise((resolve) => {
      let body = '';
      response.setEncoding('utf8');
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        try { response.destroy(); } catch (e) { /* already ending */ }
        if (!ok) return resolve(false);
        const lines = body.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
        if (!lines.length) return resolve(false);
        probe(new URL(lines[0], url).toString()).then(resolve, () => resolve(false));
      };
      response.on('data', (c) => {
        body += c;
        if (body.length > MANIFEST_HEAD_BYTES) finish(true); // manifest answered; deep check lost the race
      });
      response.on('error', () => finish(true)); // manifest answered; deep check lost the race
      response.on('end', () => finish(true));
    });
  }).catch(() => false);
}

/**
 * Same channel, different listing. Playlists carry "Sony Max HD" and "Sony MAX SD" as different
 * names, so a dead HD entry has no sibling under that exact name even though the SD feed for the
 * same channel is alive. Fold the quality/region words out of the name to find those siblings.
 */
function nameSiblings(name) {
  const canon = (n) => slug(String(n || ''))
    .replace(/(hd|sd|fhd|uhd|4k|full_?hd|india|hindi|english|telugu|tamil)/g, '')
    .replace(/_+/g, '_').replace(/^_|_$/g, '');
  const key = canon(name);
  if (!key) return [];
  return channels.filter((c) => c.name !== name && canon(c.name) === key);
}

// ---- same-channel mirrors from the iptv-org database ----------------------------------------------
//
// A `403 Token required` from an ISP panel does not mean the channel is off the air — it means THAT
// listing declines this request. iptv-org's own database (streams.json) lists, for many channels, a
// second and third feed under the same channel id: measured on this household's blocked list, exact
// same-id matches revived 9XM, Colors HD, Sony ET, Star Jalsha, Travelxp and more — no key, no relay,
// no geo trick, just another honest listing of the same channel. Name twins (a Samsung-AU "Pogo") are
// deliberately ignored: the join is the tvg-id the playlist itself declares, never the name.
const MIRROR_API = 'https://iptv-org.github.io/api/streams.json';
const MIRROR_CACHE_FILE = process.env.LIVE_MIRRORS_FILE
  || path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'live-mirrors.json');
const MIRROR_MAX_PER_CHANNEL = 2;
const MIRROR_TOTAL_MAX = 900;

let mirrorMap = null; // iptv-org channel id (lowercase, @quality stripped) -> [urls]
let mirrorsAt = 0;

function readMirrorDisk() {
  try {
    const raw = JSON.parse(fs.readFileSync(MIRROR_CACHE_FILE, 'utf8'));
    return { map: new Map(Object.entries(raw.map || {})), at: Number(raw.at) || 0 };
  } catch (e) {
    return null;
  }
}

async function loadMirrors() {
  if (mirrorMap && Date.now() - mirrorsAt < REFRESH_MS) return mirrorMap;
  try {
    const body = JSON.parse(await get(MIRROR_API, 25000));
    const map = new Map();
    for (const s of Array.isArray(body) ? body : []) {
      const id = String(s && s.channel || '').split('@')[0].trim().toLowerCase();
      const url = String(s && s.url || '');
      if (!id || !url || url.startsWith('udp://') || url.startsWith('rtmp')) continue;
      if (!map.has(id)) map.set(id, []);
      const arr = map.get(id);
      if (arr.length < 6 && !arr.includes(url)) arr.push(url);
    }
    mirrorMap = map;
    mirrorsAt = Date.now();
    try {
      fs.mkdirSync(path.dirname(MIRROR_CACHE_FILE), { recursive: true });
      const tmp = MIRROR_CACHE_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ at: mirrorsAt, map: Object.fromEntries(map) }));
      fs.renameSync(tmp, MIRROR_CACHE_FILE);
    } catch (e) {
      log('mirror list cache write failed:', e.message);
    }
    log('MIRROR DB', map.size, 'channels from iptv-org streams.json');
    return map;
  } catch (e) {
    const saved = readMirrorDisk();
    if (saved) {
      mirrorMap = saved.map;
      mirrorsAt = saved.at || Date.now(); // serve the remembered mirror set rather than none
      log('mirror list restored from disk · because', e.message);
      return mirrorMap;
    }
    log('mirror list unavailable:', e.message, '· mirrors off until the next refresh');
    return new Map();
  }
}

/**
 * Extra urls for channels the playlist already carries, keyed by the tvg-id the playlist itself
 * declares. Clones keep name/group/logo so they fold into the same wall tile and zap identity; the
 * health prober then ranks every variant like always, and a panel that says "Token required" simply
 * loses to a mirror that answers.
 */
function withMirrors(list) {
  if (!mirrorMap) {
    const saved = readMirrorDisk(); // a restart keeps mirrors even before the network round trip
    if (saved) { mirrorMap = saved.map; mirrorsAt = saved.at || Date.now(); }
  }
  const map = mirrorMap;
  if (!map || !map.size || !list.length) return list;
  const urlsByName = new Map();
  for (const c of list) {
    if (!urlsByName.has(c.name)) urlsByName.set(c.name, new Set());
    urlsByName.get(c.name).add(c.url);
  }
  // Interleaved, not appended: the prober and the player look at a channel's first few urls, so a
  // mirror must sit directly behind the listing it stands in for, not behind 792 other channels.
  const out = [];
  let added = 0;
  for (const c of list) {
    out.push(c);
    if (c.mirror || added >= MIRROR_TOTAL_MAX) continue;
    const id = String(c.tvgId || '').split('@')[0].trim().toLowerCase();
    if (!id) continue;
    const have = urlsByName.get(c.name);
    let taken = 0;
    for (const u of map.get(id) || []) {
      if (taken >= MIRROR_MAX_PER_CHANNEL || added >= MIRROR_TOTAL_MAX) break;
      if (!u || have.has(u)) continue;
      out.push({ ...c, id: c.id + '_m' + (taken + 1), url: u, quality: '', mirror: true });
      have.add(u);
      taken++;
      added++;
    }
  }
  if (added) log('MIRRORS', added, 'same-channel feeds added to', list.length, 'playlist entries');
  return out;
}


const feedCache = new Map(); // identity -> { url, at }
const FEED_CACHE_MS = 60 * 1000;
/* Ceiling for the freshness sweep inside play(): the hub mints a copy under a seconds-scale budget, so an
   unbounded sweep (four parallel feeds plus four sequential siblings, 3.5s each) could outlive the mint
   and the press would hear "no play target" from a channel that exists. Measured: 17.5s worst case
   against a 3s metadata budget, and every live channel carded as warming while the feeds merely lagged. */
const PROBE_BUDGET_MS = 2500;

function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
}

function parseM3U(text) {
  const out = [];
  const seen = new Set();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXTINF')) continue;
    const url = (lines[i + 1] || '').trim();
    if (!url || url.startsWith('#')) continue;
    const attr = (name) => {
      const m = new RegExp(name + '="([^"]*)"', 'i').exec(line);
      return m ? m[1] : '';
    };
    const title = (line.split(',').slice(1).join(',') || '').trim();
    if (!title) continue;
    let name = title;
    let quality = '';
    const q = /\((\d{3,4}p)\)\s*$/i.exec(name);
    if (q) {
      quality = q[1];
      name = name.slice(0, q.index).trim();
    }
    if (!name) continue;
    const key = name.toLowerCase() + '|' + quality;
    if (seen.has(key)) continue;
    seen.add(key);
    // iptv-org groups can be compound ("Business;News") - split into clean genres.
    const groups = (attr('group-title') || 'General')
      .split(';')
      .map((x) => x.trim())
      .filter(Boolean);
    out.push({
      id: ID_PREFIX + (slug(attr('tvg-id')) || slug(name) + '_' + out.length),
      name,
      tvgId: attr('tvg-id') || '', // what an XMLTV guide keys this channel by, when the playlist says
      group: groups[0],
      groups,
      logo: attr('tvg-logo'),
      url,
      quality,
    });
  }
  // Same channel name, several variants: list the lightest first, so the default pick is the one
  // that survives a Wi-Fi dip instead of the 1080p feed that stalls.
  const qbits = (c) => Number(String(c.quality || '').replace(/\D/g, '')) || 0;
  out.sort(
    (a, b) => a.name.localeCompare(b.name) || qbits(a) - qbits(b),
  );
  return out;
}

function kidsChannels() {
  return channels.filter(
    (c) =>
      c.groups.some((g) => KIDS_GROUPS.includes(g)) &&
      !KIDS_BLOCK.some((b) => c.name.startsWith(b)),
  );
}

// Which allowed languages each stream URL appears under, from iptv-org's per-language playlists.
// Returns url -> { names: ['Hindi', …] } (display names for the legacy surface, unchanged from the old
// addon) and codes: ['hin', …] (the §1 `languages` codes the hub rules work on).
async function languageByStreamUrl(langs) {
  const map = new Map();
  const failed = [];
  for (const code of langs) {
    try {
      const text = await get(`https://iptv-org.github.io/iptv/languages/${code}.m3u`);
      let hits = 0;
      for (const line of text.split('\n')) {
        const u = line.trim();
        if (u && !u.startsWith('#')) {
          const entry = map.get(u) || { names: [], codes: [] };
          entry.names.push(LANG_NAMES[code] || code);
          entry.codes.push(code);
          map.set(u, entry);
          hits++;
        }
      }
      console.log(new Date().toISOString(), 'language', code, 'ok:', hits, 'streams');
    } catch (e) {
      failed.push(code + ': ' + e.message);
    }
  }
  if (failed.length) console.error(new Date().toISOString(), 'language playlists failed:', failed.join('; '));
  return map;
}

// The last good parse, on disk. A playlist is a text file someone else hosts; the wall the household
// watches should not depend on that host answering the one time this box happens to boot.
function readSavedPlaylist(url) {
  try {
    const raw = JSON.parse(fs.readFileSync(PLAYLIST_CACHE_FILE, 'utf8'));
    if (!raw || !Array.isArray(raw.channels) || !raw.channels.length) return null;
    // A different playlist URL is a different household decision: the old wall is not the one on screen.
    if (raw.url !== url) return null;
    return raw;
  } catch (e) {
    return null;
  }
}

function saveSavedPlaylist(url, list) {
  try {
    fs.mkdirSync(path.dirname(PLAYLIST_CACHE_FILE), { recursive: true });
    const tmp = PLAYLIST_CACHE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ url, fetchedAt: Date.now(), channels: list }));
    fs.renameSync(tmp, PLAYLIST_CACHE_FILE);
  } catch (e) {
    log('playlist cache write failed:', e.message); // costs a re-fetch later, nothing else
  }
}

function install(list, url, fetchedAt) {
  allChannels = list;
  channels = selected(withMirrors(list));
  lastFetch = Date.now();
  listFetchedAt = Number(fetchedAt) || Date.now();
  lastPlaylistUrl = url;
  lastError = null;
  failureStreak = 0;
}

/** A failed fetch asks again on a short ladder, never six hours later. */
function scheduleRetry() {
  if (retryTimer) return;
  const step = RETRY_STEPS_MS[Math.min(failureStreak, RETRY_STEPS_MS.length - 1)];
  failureStreak++;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    refresh(true).catch(() => {});
  }, step);
  if (retryTimer.unref) retryTimer.unref();
  log('playlist retry in', Math.round(step / 1000) + 's');
}

/**
 * The network gave nothing. Keep whatever this process already has; if this process has nothing, put
 * back the last parse this box read from disk; either way, ask again soon instead of at the next tick
 * of the six-hour clock. An empty Live TV tab that lasts an evening was the whole cost of the old code.
 */
function fallBack(url, why) {
  if (!allChannels.length) {
    const saved = readSavedPlaylist(url);
    if (saved) {
      install(saved.channels, url, saved.fetchedAt);
      fromDisk = true;
      log('playlist restored from disk:', channels.length, 'channels, last fetched',
        new Date(listFetchedAt).toISOString(), '· because', why);
    }
  }
  scheduleRetry();
}

async function refresh(force = false) {
  if (loading) return loading;
  const url = playlistUrl();
  // No playlist is a decision, not a broken install: the owner has not chosen a live source, so there is
  // no live TV here to show. Say what is missing instead of fetching a default nobody asked for.
  if (!url) {
    allChannels = [];
    channels = [];
    lastError = 'no live playlist configured (settings.live.playlist is empty)';
    lastFetch = Date.now();
    return channels;
  }
  // The owner may have changed the playlist since the last fetch; a stale list must not outlive that.
  if (!force && channels.length && url === lastPlaylistUrl && Date.now() - lastFetch < REFRESH_MS) {
    return Promise.resolve(channels);
  }
  const langs = allowLanguages();
  loading = get(url)
    .then(async (text) => {
      let parsed = parseM3U(text);
      if (parsed.length) {
        if (langs.length) {
          const byUrl = await languageByStreamUrl(langs);
          if (byUrl.size) {
            for (const c of parsed) {
              const hit = byUrl.get(c.url);
              c.langs = hit ? hit.names : [];
              c.langCodes = hit ? hit.codes : [];
            }
            // The language list annotates and ranks a channel; it must never make a channel on the
            // household's own wall unplayable. Dropping the ones iptv-org's language playlists did
            // not happen to list left 202 of 384 curated channels with no source at all — the wall
            // showed them (the per-profile lineup is built from allChannels) and every press ended
            // in "off the air". Keep them; `catalog` still filters when a screen asks for a language.
            console.log(new Date().toISOString(), 'language annotated:',
              parsed.filter((c) => (c.langs || []).length).length, 'of', parsed.length);
          }
        }
        await loadMirrors(); // same-channel feeds from the iptv-org db, folded in below
        install(parsed, url);
        fromDisk = false;
        saveSavedPlaylist(url, parsed);
        console.log(new Date().toISOString(), 'playlist ok:', channels.length, 'channels');
      } else {
        lastError = 'playlist parsed to 0 channels';
        console.error(new Date().toISOString(), lastError, '·', allChannels.length, 'channels kept');
        fallBack(url, lastError);
      }
      return channels;
    })
    .catch((e) => {
      lastError = e.message;
      console.error(new Date().toISOString(), 'playlist fetch failed:', e.message, '·',
        allChannels.length ? allChannels.length + ' channels already in memory' : 'nothing in memory yet');
      fallBack(url, e.message);
      return channels;
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

function findChannel(id) {
  return channels.find((c) => c.id === id);
}

// ---- channel health: core/live-health.js drives what this provider publishes ----------------------

let probing = null;

/** identity -> { name, urls[] } for the whole current playlist, lightest variant first. */
function probeTargets() {
  const byIdentity = new Map();
  for (const c of channels) {
    const identity = identityForName(c.name);
    if (!byIdentity.has(identity)) byIdentity.set(identity, { identity, name: c.name, urls: [] });
    byIdentity.get(identity).urls.push(c.url);
  }
  return [...byIdentity.values()];
}

/**
 * One bounded-concurrency pass over the playlist, then the zap numbering.
 *
 * The numbers are assigned in the order the curated live row shows channels — the feeds the hub
 * watched answer first, then the ones it has never managed to check, then the ones it watched fail —
 * and inside each of those classes the playlist's own alphabetical order. Because core/live-health.js
 * persists the number it handed an identity, the list is identical after a restart: the TV app can
 * label the wall "1. Sab TV", "2. &TV" and zap the same way tomorrow.
 */
async function probePass(label) {
  if (probing) return probing;
  probing = (async () => {
    const targets = probeTargets();
    if (!targets.length) return { checked: 0, ok: 0 };
    await liveHealth.probe(targets, { label });
    const rank = (t) => liveHealth.rank(t.identity);
    const ordered = targets
      .slice()
      .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
      .map((t) => t.identity);
    const numbers = liveHealth.assignNumbers(ordered);
    log('LIVE NUMBERS', numbers.assigned, 'new of', numbers.total);
    return numbers;
  })().finally(() => {
    probing = null;
  });
  return probing;
}

function genres() {
  const set = new Set();
  for (const c of channels) for (const g of c.groups) set.add(g);
  return [...set].sort((a, b) => a.localeCompare(b));
}

function qbits(q) {
  return Number(String(q || '').replace(/\D/g, '')) || 0;
}

// ---- hub §1 items -------------------------------------------------------------------------------
// One tile per channel NAME; every quality variant of that name is a `sources[]` entry. The
// identity is the §1 fallback form `norm:<slug>` (a live channel has no year).

function identityForName(name) {
  return 'norm:' + slug(name);
}

/**
 * The owner's selection over the playlist. This is deliberately applied to the published list rather than
 * to the row: a hidden channel must not be probed, numbered, searched or played, and a hidden group must
 * leave the catalogue as one decision. `allChannels` keeps the published list so the channel manager can
 * offer a hidden channel back.
 */
function selected(list) {
  const live = (settings.get().live || {});
  const hidden = new Set(live.hidden || []);
  const groups = new Set(live.groupsHidden || []);
  return list.filter((c) => {
    if (hidden.has(identityForName(c.name))) return false;
    if ((c.groups || []).some((g) => groups.has(g))) return false;
    return true;
  });
}

/** The published channels, with the owner's selection state, for the Settings screen. */
function channelList() {
  const live = (settings.get().live || {});
  const hidden = new Set(live.hidden || []);
  const groups = new Set(live.groupsHidden || []);
  const out = allChannels.map((c) => ({
    identity: identityForName(c.name),
    name: c.name,
    group: c.group,
    groups: c.groups,
    logo: c.logo || null,
    quality: c.quality || null,
    enabled: !hidden.has(identityForName(c.name)) && !(c.groups || []).some((g) => groups.has(g)),
    number: liveHealth.numberFor(identityForName(c.name)) || null,
  }));
  // The wall used to publish these blind and in raw playlist order: a channel the hub had watched
  // fail looked identical to a working one, and the tile order had nothing to do with the numbers it
  // prints. Same verdicts and same working-first, number-then-name order as the live row.
  for (const c of out) {
    const h = liveHealth.get(c.identity);
    c.health = h ? (h.ok ? 'working' : 'dead') : 'unknown';
    // What's on right now, tile by tile — only when the owner configured a guide, so a hub without
    // one publishes exactly what it published before.
    const epg = guide.nowNext({ name: c.name, tvgId: c.tvgId || '' });
    if (epg.now || epg.next) { c.now = epg.now; c.next = epg.next; }
  }
  out.sort((a, b) => liveHealth.compare(
    { identity: a.identity, title: a.name },
    { identity: b.identity, title: b.name },
  ));
  return out;
}

function channelGroups() {
  const set = new Set();
  for (const c of allChannels) for (const g of c.groups || []) set.add(g);
  return [...set].sort((a, b) => a.localeCompare(b));
}

/** Group the parsed channel variants into §1 items (identity = norm:<slug(name)>). */
function hubItems(list) {
  const byName = new Map();
  for (const c of list) {
    const identity = identityForName(c.name);
    let item = byName.get(identity);
    if (!item) {
      item = {
        identity,
        type: 'channel',
        title: c.name,
        year: null,
        poster: c.logo || null,
        backdrop: c.logo || null,
        logo: c.logo || null,
        match: null,
        maturity: null,
        durationMs: null,
        languages: null,
        genres: null,
        addedAt: null,
        releasedAt: null,
        inCinemas: false,
        live: { now: null, quality: c.quality || null },
        progress: null,
        sources: [],
      };
      byName.set(identity, item);
    }
    item.sources.push({
      provider: 'live', // what the client renders: a transport word, not our plugin name
      _addon: PROVIDER_ID,
      label: c.quality ? c.quality + ' stream' : 'stream',
      kind: /\.m3u8(\?|$)/i.test(c.url) ? 'hls' : 'http',
      quality: c.quality || null,
      sizeBytes: null,
      risk: null,
      _url: c.url, // internal: lets the health record point at the variant that actually answered
    });
    const langs = c.langCodes || [];
    if (langs.length) item.languages = [...new Set([...(item.languages || []), ...langs])];
    item.genres = [...new Set([...(item.genres || []), ...c.groups])];
    if (qbits(c.quality) > qbits(item.live.quality)) item.live.quality = c.quality;
  }

  // Additive on the §1 `live` object: what the prober saw, the stable zap number, and — when the
  // owner pointed settings.live.xmltv at a guide — what is on this channel right now and what follows.
  //   live.health   "working" | "blocked" | "dead" | "unknown"
  //                 blocked = the channel exists and the provider declined this request (country,
  //                 token, hotlink rule) — different news from "nothing is answering".
  //   live.checkedAt / live.latencyMs / live.error   the probe record behind that verdict
  //   live.number   1, 2, 3 … assigned once and kept across restarts (core/live-health.js)
  //   live.now / live.next  { title, start, stop, minsLeft, progress } from core/guide.js, or null
  for (const item of byName.values()) {
    const h = liveHealth.get(item.identity);
    item.live.health = !h || liveHealth.rank(item.identity) === 1 ? 'unknown'
      : h.ok ? 'working' : h.status === 'blocked' ? 'blocked' : 'dead';
    item.live.checkedAt = h ? h.checkedAt : null;
    item.live.latencyMs = h ? h.latencyMs : null;
    item.live.error = h && !h.ok ? h.error : null;
    item.live.number = liveHealth.numberFor(item.identity);
    const tvgId = (channels.find((c) => identityForName(c.name) === item.identity && c.tvgId) || {}).tvgId || '';
    const epg = guide.nowNext({ name: item.title, tvgId });
    item.live.now = epg.now;
    item.live.next = epg.next;
    if (h && h.ok && h.url) {
      const at = item.sources.findIndex((s) => s._url === h.url);
      if (at > 0) item.sources.unshift(item.sources.splice(at, 1)[0]);
    }
  }
  return [...byName.values()];
}

function channelForSource(item, source) {
  const variants = channels.filter((c) => identityForName(c.name) === item.identity);
  if (!variants.length) return null;
  if (source && source.quality) {
    const exact = variants.find((c) => c.quality === source.quality);
    if (exact) return exact;
  }
  // No explicit pick: hand back the variant the prober watched answer instead of just the lightest,
  // so a channel that has one dead feed and one live one still plays.
  const h = liveHealth.get(item.identity);
  if (h && h.ok && h.url) {
    const live = variants.find((c) => c.url === h.url);
    if (live) return live;
  }
  return variants[0]; // lightest variant first (parseM3U sorted them that way)
}

function feedFor(c) {
  return {
    url: c.url,
    headers: { 'User-Agent': UA, Referer: new URL(c.url).origin + '/' },
    kind: /\.m3u8(\?|$)/i.test(c.url) ? 'hls' : 'http',
    expiresAt: null, // iptv-org feeds are not signed; they die when the feed dies
  };
}

function catalogMeta(c) {
  const langs = c.langs || [];
  return {
    id: c.id,
    type: 'tv',
    name: c.name + (c.quality ? ' (' + c.quality + ')' : ''),
    genre: c.groups,
    language: langs.join(', ') || undefined,
    poster: c.logo || undefined,
    posterShape: 'landscape',
    description:
      'Live TV • ' + (langs.join(', ') ? langs.join('/') + ' • ' : '') + c.groups.join(' • ') +
      (c.quality ? ' • ' + c.quality : ''),
  };
}

function ytFreeManifestPart() {
  return {
    id: 'org.local.iptvindia',
    version: '1.0.0',
    name: 'India Live TV',
    description:
      'Free to air Indian TV channels from the iptv-org public playlist (' +
      channels.length +
      ' channels). Served from your own box - streams are third party and may go offline.',
    resources: [
      { name: 'catalog', types: ['tv'], idPrefixes: [CATALOG_ID, KIDS_CATALOG_ID] },
      { name: 'meta', types: ['tv'], idPrefixes: [ID_PREFIX] },
      { name: 'stream', types: ['tv'], idPrefixes: [ID_PREFIX] },
    ],
    types: ['tv'],
    catalogs: [
      {
        type: 'tv',
        id: CATALOG_ID,
        name: 'India Live TV',
        extra: [
          { name: 'genre', isRequired: false, options: genres() },
          { name: 'language', isRequired: false, options: allowLanguages().map((c) => LANG_NAMES[c] || c) },
          { name: 'search', isRequired: false },
        ],
      },
      {
        type: 'tv',
        id: KIDS_CATALOG_ID,
        name: 'India Kids TV',
        extra: [{ name: 'search', isRequired: false }],
      },
    ],
    idPrefixes: [ID_PREFIX],
    behaviorHints: { configurable: false, adult: false },
  };
}

module.exports = {
  id: PROVIDER_ID,
  name: 'Live TV playlists',
  native: true,
  kind: 'channel',
  priority: 10,
  /**
   * The identity namespaces this provider owns outright, because it minted them from its own playlist:
   * `norm:<slug>` on the hub contract, `inlive___…` on the compat rails. `/app/v1` uses this to settle an
   * identity locally instead of asking add-ons that never published it (index.js `nativeOwnerOf`).
   */
  namespaces: ['norm:', ID_PREFIX],

  // Hub-side warmup: /app/v1 never waits on the network, it reads whatever this holds.
  start() {
    // Playlist first, then the health pass behind it — both in the background, never awaited, so a
    // slow playlist or a wall of dead feeds cannot delay the hub coming up. The guide (if the owner
    // configured one) rides along: now/next is header polish and must never gate playback.
    // Put the last good wall up before the network has said anything: a hub that boots with a dead
    // DNS used to open Live TV as an empty room for six hours.
    const url = playlistUrl();
    const saved = url ? readSavedPlaylist(url) : null;
    if (saved) {
      install(saved.channels, url, saved.fetchedAt);
      fromDisk = true;
      log('playlist loaded from disk:', channels.length, 'channels, fetched',
        new Date(listFetchedAt).toISOString());
    }
    refresh(true).then(() => probePass('startup'));
    guide.refresh(true);
    const t = setInterval(() => refresh(true).then(() => probePass('playlist refresh')), REFRESH_MS);
    if (t.unref) t.unref();
    const h = setInterval(() => {
      // A configured guide is re-fetched on the same beat the feeds are re-probed: 30 min is what
      // keeps "now/next" honest without hammering the guide host.
      guide.refresh();
      if (channels.length) probePass('health refresh');
    }, HEALTH_REFRESH_MS);
    if (h.unref) h.unref();
  },
  // Legacy compat keeps the old behaviour: the first request waits for the playlist.
  async ensure() {
    await refresh();
  },

  async catalogs() {
    // The ids stay (`in_live`, `in_kids`) because the installed app's legacy addon asks for them by name
    // and a renamed catalog is a broken addon on someone's TV. The display names cannot stay: whose
    // country's TV this is comes from the owner's playlist, and a row labelled "India Live TV" above a
    // Brazilian playlist is the hub contradicting its own settings.
    return [
      // `type` and `genreOptions` are what the owner's Categories screen reads: a catalog can state the
      // genres it actually publishes, so no screen has to guess one. Both are the live groups this box
      // fetched, in this box's language, not a list baked into the build.
      { id: CATALOG_ID, name: 'Live TV', type: 'tv', extra: ['search', 'genre', 'language'], genreOptions: genres() },
      { id: KIDS_CATALOG_ID, name: 'Kids Live TV', type: 'tv', extra: ['search'], genreOptions: [] },
    ];
  },

  /**
   * Refetch now, in the background: the owner just changed `settings.live` (a different playlist, or a
   * different language policy, which is also a filter here). Nothing waits on it, and the row fills in a
   * second later — a settings screen that needs a restart to show its own effect is a settings screen
   * that lied.
   */
  reload() {
    loading = null;
    return refresh(true).catch((e) => console.log(new Date().toISOString(), 'live reload failed:', e.message));
  },

  /**
   * Why the wall is the size it is, for the Live settings screen and the channel manager. A hub whose
   * playlist host hiccuped used to look exactly like a hub with no live TV: an empty row, no words.
   */
  status() {
    return {
      playlist: playlistUrl() || null,
      channels: channels.length, // what the household may watch, after the owner's hidden list
      published: allChannels.length,
      fetchedAt: listFetchedAt || null,
      lookedAt: lastFetch || null,
      fromDisk,
      lastError,
    };
  },

  /** The playlist did not change, only which channels the owner wants. No network, no re-probe. */
  reselect() {
    channels = selected(allChannels);
    return channels;
  },

  channelList,
  channelGroups,

  /** Cache-only: returns [] until the first playlist fetch lands, never blocks the caller. */
  async catalog(catalogId, extra = {}) {
    if (catalogId !== CATALOG_ID && catalogId !== KIDS_CATALOG_ID) return [];
    let list = catalogId === KIDS_CATALOG_ID ? kidsChannels() : channels;
    const genre = extra.genre;
    const language = extra.language;
    const search = (extra.search || '').toLowerCase();
    if (genre) list = list.filter((c) => c.groups.includes(genre));
    if (language) list = list.filter((c) => (c.langCodes || []).includes(language) || (c.langs || []).includes(language));
    if (search) list = list.filter((c) => c.name.toLowerCase().includes(search));
    const items = hubItems(list);
    // Working channels first, then the zap order — a viewer scrolling this catalog should never land
    // on a feed the hub already watched fail.
    items.sort(liveHealth.compare);
    return Number.isFinite(extra.limit) ? items.slice(0, extra.limit) : items;
  },

  async meta(identity) {
    // One channel leaves this provider under two names, and both have to resolve here. `norm:<slug>` is
    // the hub-contract identity (`identityForName`) that the rail, the hidden list and the health ledger
    // key on. `inlive___…` is the compat id this same file mints for every playlist row (parse, line 320),
    // and it is what `/catalog/tv/in_live.json` puts on the tile a viewer presses — so a press on a
    // channel that plays perfectly through the compat route used to find nothing here, fall through to the
    // video add-ons, and come back as "the sources that carry this title are not answering right now".
    // An identity this hub published is this hub's to name: match it in whichever namespace it arrived in.
    if (!identity) return null;
    const id = String(identity);
    let list;
    if (id.startsWith(ID_PREFIX)) list = channels.filter((c) => c.id === id);
    else if (id.startsWith('norm:')) list = channels.filter((c) => identityForName(c.name) === id);
    else return null;
    return list.length ? hubItems(list)[0] : null;
  },

  /**
   * Cheap URL for core/probe.js: the variant this source names, with the same headers play() will send,
   * and no round trip. A channel has several feeds and the viewer's complaint is exactly "which of
   * these actually streams", so measuring the one the player is about to open is the whole point.
   */
  sourceTarget(identity, source) {
    const url = source && source._url;
    if (!url || !/^https?:\/\//i.test(url)) return null;
    let referer = null;
    try {
      referer = new URL(url).origin + '/';
    } catch (e) { /* a malformed playlist entry is measured without a Referer, not at all */ }
    return { url, headers: referer ? { 'User-Agent': UA, Referer: referer } : { 'User-Agent': UA } };
  },

  async play(identity, source) {
    const item = await this.meta(identity);
    if (!item) return null;
    // The saved health is a fact about the URL the prober watched, and a playlist refresh can replace
    // that URL while the verdict survives. So try variants, not just the lightest: probe the feeds
    // (health-matching first) and hand the player one that answered. A channel with a dead first
    // entry and a live second one used to be "off the air" even though the household could watch it.
    const variants = channels.filter((c) => identityForName(c.name) === item.identity);
    if (!variants.length) return null;
    const wanted = source && source.quality
      ? variants.filter((c) => c.quality === source.quality) : variants;
    const h = liveHealth.get(identity);
    const ordered = wanted.slice().sort((a, b) => {
      if (h && h.ok && h.url === a.url) return -1;
      if (h && h.ok && h.url === b.url) return 1;
      return 0;
    });
    const cached = feedCache.get(identity);
    if (cached && Date.now() - cached.at < FEED_CACHE_MS
        && ordered.some((c) => c.url === cached.url)) {
      return feedFor(ordered.find((c) => c.url === cached.url));
    }
    const candidates = ordered.slice(0, 4);
    // Race the sweep against a short deadline so the mint always receives a copy in time (PROBE_BUDGET_MS).
    const probeDeadline = Date.now() + PROBE_BUDGET_MS;
    const probeOnce = async (c) => {
      const left = probeDeadline - Date.now();
      if (left <= 0) return false;
      const headers = { 'User-Agent': UA, Referer: new URL(c.url).origin + '/' };
      return feedAlive(c.url, headers, Math.min(3500, left));
    };
    const verdicts = await Promise.all(candidates.map(async (c) => ({ c, ok: await probeOnce(c) })));
    const hit = verdicts.find((v) => v.ok);
    if (hit) {
      feedCache.set(identity, { url: hit.c.url, at: Date.now() });
      liveHealth.report(identity, true, hit.c.url, null); // the wall's health reflects real viewers
      return feedFor(hit.c);
    }
    // Same channel under a different listing (HD dead, SD alive) is still that channel; a real TV
    // app downgrades quality rather than telling the viewer the channel does not exist.
    for (const c of nameSiblings(item.title).slice(0, 4)) {
      if (await probeOnce(c)) {
        feedCache.set(identity, { url: c.url, at: Date.now() });
        liveHealth.report(identity, true, c.url, null);
        return feedFor(c);
      }
    }
    // Nothing answered: say so, and hand back the first variant so the client gets the same honest
    // failure it would have had without the probe, rather than "no source" for a channel that exists.
    liveHealth.report(identity, false, candidates[0] ? candidates[0].url : null, 'no feed answered');
    return feedFor(variants[0]);
  },
  stats() {
    return {
      channels: channels.length,
      kidsChannels: kidsChannels().length,
      tiles: hubItems(channels).length,
      languages: allowLanguages().join(','),
      playlist: playlistUrl(),
      lastFetch: lastFetch ? new Date(lastFetch).toISOString() : null,
      lastError,
      health: liveHealth.status(), // {checked, working, dead, unknown, numbered, updatedAt}
      guide: guide.status(), // {configured, channels, programmes, updatedAt, error} — core/guide.js
    };
  },

  // ---- legacy addon compatibility (byte-compatible with iptv-india-addon.js) ------------------
  legacy: {
    idPrefixes: [ID_PREFIX],
    catalogIds: [CATALOG_ID, KIDS_CATALOG_ID],
    async ensure() {
      await refresh();
    },
    manifestPart() {
      return ytFreeManifestPart();
    },
    // /catalog/tv/<in_live|in_kids>[/<extra>].json
    async catalog(type, catId, extra) {
      if (type !== 'tv' || (catId !== CATALOG_ID && catId !== KIDS_CATALOG_ID)) return null;
      await refresh();
      const search = (extra.get('search') || '').toLowerCase();
      const limit = Number(extra.get('limit') || 1000);
      const genre = extra.get('genre');
      const language = extra.get('language');
      let list = catId === KIDS_CATALOG_ID ? kidsChannels() : channels;
      if (genre) list = list.filter((c) => c.groups.includes(genre));
      if (language) list = list.filter((c) => (c.langs || []).includes(language));
      if (search) list = list.filter((c) => c.name.toLowerCase().includes(search));
      return { status: 200, body: { metas: list.slice(0, limit).map(catalogMeta) } };
    },
    // /meta/tv/inlive___.json
    async meta(remoteId) {
      await refresh();
      const c = findChannel(remoteId);
      // Legacy clients read `metas`; the predecessor addon answered `meta`. Ship both keys so a
      // strict spec client and an old installed app each find what they expect.
      if (!c) return { status: 404, body: { meta: null, metas: [] } };
      const meta = Object.assign(catalogMeta(c), {
        releaseInfo: 'Live',
        links: [],
        background: c.logo || undefined,
      });
      return { status: 200, body: { meta, metas: [meta] } };
    },
    // /stream/tv/inlive___.json
    async stream(remoteId) {
      await refresh();
      const c = findChannel(remoteId);
      if (!c) return { status: 404, body: { streams: [] } };
      return {
        status: 200,
        body: {
          streams: [
            {
              name: c.name + (c.quality ? ' • ' + c.quality : '') + '\n' + c.group,
              title: c.name,
              url: c.url,
              external: false,
              behaviorHints: {
                notWebReady: true,
                bingeGroup: 'iptv-' + c.id,
                proxyHeaders: {
                  request: { 'User-Agent': UA, Referer: new URL(c.url).origin + '/' },
                  response: { 'Access-Control-Allow-Origin': '*' },
                },
              },
            },
          ],
        },
      };
    },
  },
};
