// Shared fixture definitions for the ranking-golden equivalence harness.
//
// One source of truth for both sides of the comparison:
//   gen-golden.mjs runs the REAL p81 hub/rules/source_ranking.js (CommonJS) with these stubs
//   injected through require.cache, and records its output as golden.json.
//   run.mjs runs the v2 packages/core/source-ranking.js with the same stubs as injected deps.
//
// Every stub is deliberately small and identical on both sides: the harness proves the v2
// translation of the RULE, not the behaviour of the hub-core modules it stands in for.
// Zero CJK glyphs anywhere in this file (workspace language policy).

import { createHash } from 'node:crypto';

/** The clock both sides run under. Frozen so probe ages and "measured Xs ago" strings are reproducible. */
export const FIXED_NOW = 1700000000000;

function sha1Hex(text) {
  return createHash('sha1').update(String(text)).digest('hex');
}

// ---- quality.js stub: transcribed verbatim from p81 hub/core/quality.js ------------------------
// BANDS (lines 34-42), rankOf (47-51), peersOf (286-300), withinTierCompare (251-268). In v2 the
// real module IS the deps.quality seam; the fixture uses the same table on both sides, so the
// comparison tests the rule, not the ladder.

const BANDS = [
  { band: '360p', rank: 1, name: '360p' },
  { band: '480p', rank: 2, name: '480p' },
  { band: '576p', rank: 2, name: '576p' },
  { band: '720p', rank: 3, name: '720p' },
  { band: '1080p', rank: 4, name: '1080p' },
  { band: '1440p', rank: 4.5, name: '1440p' },
  { band: '2160p', rank: 5, name: '4K' },
];
const BAND_RANK = Object.fromEntries(BANDS.map((b) => [b.band, b.rank]));

function rankOf(band) {
  const r = BAND_RANK[String(band || '').toLowerCase()];
  return Number.isFinite(r) ? r : 0;
}

function peersOf(source) {
  if (!source) return null;
  // `Number(null)` is 0, so a field that is merely absent must be tested before it is ever converted.
  const count = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const peers = count(source.peers);
  if (peers !== null) return peers;
  return count(source.seeders);
}

function withinTierCompare(a, b) {
  const sa = Number(a && a.sizeBytes), sb = Number(b && b.sizeBytes);
  const ka = Number.isFinite(sa) && sa > 0, kb = Number.isFinite(sb) && sb > 0;
  if (ka && kb && sa !== sb) return sa - sb;
  if (ka !== kb) return ka ? -1 : 1;
  const pa = peersOf(a), pb = peersOf(b);
  const ja = pa !== null, jb = pb !== null;
  if (ja && jb && pa !== pb) return pb - pa;
  if (ja !== jb) return ja ? -1 : 1;
  return 0;
}

export const qualityStub = { BANDS, rankOf, peersOf, withinTierCompare };

// ---- probe.sourceId stub -------------------------------------------------------------------------
// p81 hashes _addon/provider/kind/quality/sizeBytes/label/_url into a stable id. The fixture only
// needs determinism (the same source must get the same id on both sides), so this mirrors the field
// list and sha1s it. Not the production hash.

function stubSourceId(source) {
  const parts = [source._addon, source.provider, source.kind, source.quality, source.sizeBytes, source.label, source._url];
  return 'fx-' + sha1Hex(parts.map((p) => (p == null ? '' : String(p))).join('|'));
}

// ---- readahead.keyOf stub ------------------------------------------------------------------------
// Mirrors p81 hub/core/readahead.js keyOf: hash+fileId when the memo knows a file, otherwise the
// sha1 of the url. Both sides use this, so a freshFail memo keyed by url lands on the same source.

function stubKeyOf(who) {
  if (!who) return null;
  if (who.hash || who.fileId != null) {
    return String(who.hash || '') + ':' + (who.fileId == null ? '' : who.fileId);
  }
  if (who.url) return 'u:' + sha1Hex(who.url);
  return null;
}

function hostOf(url) {
  const m = /^https?:\/\/([^/]+)/i.exec(String(url || ''));
  return m ? m[1].toLowerCase() : null;
}

// ---- debridge hash extraction stub ----------------------------------------------------------------
// p81 hashOfSource pulls a 40-char hex digest out of infoHash/hash/magnet/_url. The fixture only
// needs hex-40; that covers every cache-hit case below.

function stubHashOf(source) {
  if (!source) return null;
  for (const field of ['infoHash', 'hash', '_url', 'url']) {
    const v = source[field];
    if (!v) continue;
    const m = /[0-9a-f]{40}/i.exec(String(v));
    if (m) return m[0].toLowerCase();
  }
  return null;
}

// ---- probeEnabled --------------------------------------------------------------------------------
// Mirrors the v2 factory's computation from deps.options.probeEnabled (and p81's PROBE_ENABLED env
// read): booleans pass through; anything else is compared against the OFF list with "unset" = '1'.
// Both sides must agree or the probe-disabled case would not be a parity test.

const PROBE_OFF = ['0', 'false', 'off', 'no'];
export function probeEnabledFor(world) {
  const v = world.probeEnabled;
  if (typeof v === 'boolean') return v;
  return !PROBE_OFF.includes(String(v == null ? '1' : v).toLowerCase());
}

// ---- prefs.resolve stub --------------------------------------------------------------------------
// The fixture's ctx.profile carries fully-resolved prefs, so resolve is the identity projection
// onto them. The real p81 prefs.resolve merges caps and defaults; that is out of scope here —
// both sides get this same function, so the comparison tests the rule's use of the resolved prefs.

function prefsResolve(profile) {
  return (profile && profile.prefs) || {};
}

// ---- stub builders ---------------------------------------------------------------------------------

/** Stubs in the SHAPE p81's requires expect: { resolve }, { get }, { ENABLED, limits, sourceId }, ... */
export function buildStubs(world) {
  const w = world || {};
  const deadHosts = new Set((w.deadHosts || []).map((h) => h.toLowerCase()));
  const sickHosts = new Set((w.sickHosts || []).map((h) => h.toLowerCase()));
  const freshFails = w.freshFails || [];
  const knownHashes = new Set((w.accountKnowsHashes || []).map((h) => h.toLowerCase()));

  return {
    prefsResolve,
    liveHealth: { get: (identity) => (w.liveHealth && w.liveHealth[identity]) || null },
    probe: {
      ENABLED: probeEnabledFor(w),
      limits: { OK_TTL_MS: 240000 },
      sourceId: stubSourceId,
    },
    readahead: {
      deadHostFor: (url) => {
        const host = hostOf(url);
        return host && deadHosts.has(host) ? { status: 404 } : null;
      },
      dataSickFor: (url) => {
        const host = hostOf(url);
        return host && sickHosts.has(host) ? { fails: 6 } : null;
      },
      freshFailFor: (who) => {
        const key = stubKeyOf(who);
        if (!key) return null;
        const hit = freshFails.find((f) => stubKeyOf(f.who) === key);
        return hit ? hit.info : null;
      },
    },
    settings: { languages: () => (w.langs || []).slice() },
    quality: qualityStub,
    debridge: {
      accountKnows: (source) => {
        const h = stubHashOf(source);
        return h !== null && knownHashes.has(h);
      },
      cacheBonus: () => 420,
      backedBonus: () => 260,
    },
  };
}

/** The v2 factory's deps: same stubs, re-homed onto the seam names source-ranking.js expects. */
export function buildDeps(world) {
  const s = buildStubs(world);
  return {
    prefsResolve: s.prefsResolve,
    liveHealth: s.liveHealth,
    probeMeasure: { limits: s.probe.limits, sourceId: s.probe.sourceId },
    readahead: s.readahead,
    settings: s.settings,
    quality: s.quality,
    debridge: s.debridge,
    options: { probeEnabled: (world || {}).probeEnabled },
  };
}

// ---- projection ----------------------------------------------------------------------------------
// What the harness compares per source. The rule never writes `checked` (the addon/media layer
// sets it before ranking), so it appears only when the fixture put it there; both sides echo it.

export function project(item) {
  return item.sources.map((s) => {
    const row = { id: s.id, label: s.label, score: s.score, why: s.why };
    if ('status' in s) row.status = s.status;
    if ('checked' in s) row.checked = s.checked;
    if ('tagline' in s) row.tagline = s.tagline;
    if ('starvedSwarm' in s) row.starvedSwarm = s.starvedSwarm;
    if ('deadSwarm' in s) row.deadSwarm = s.deadSwarm;
    return row;
  });
}

// ---- the cases ------------------------------------------------------------------------------------
// Each case: { name, world, item, ctx }. `world` feeds the stubs; `item`/`ctx` are cloned per run.
// Together they cover: hindi-preferred vs english-only, size cap overflow, bitrate cap, starved
// swarm boundary, probe fast/slow/dead/stale/manifest answers, PROBE_ENABLED-off parity, debridge
// cache + backed bonuses, audio fallback steps, quality tier pick, lowest-quality preference, grade
// penalty, web-link demotion, dead/sick/fresh-fail hosts, live channel feeds, tie-breaking by
// size/peers/risk, and hard constraints keeping everything listed.

export const CASES = [
  {
    name: 'hindi-stated-beats-english-claim',
    world: { langs: ['hin', 'eng'] },
    item: {
      type: 'movie', title: 'Spider-Verse 2023', durationMs: 7200000,
      sources: [
        {
          provider: 'yt', kind: 'torrent', label: 'Spider-Verse.2023.1080p.WEB-DL.DD+.5.1.Eng',
          quality: '1080p', band: '1080p', sizeBytes: 3900000000, seeders: 400,
          _langs: ['eng'], _url: 'magnet:?xt=urn:btih:eng1080aaaa',
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Spider-Verse.2023.720p.HiTATCHI.Hin.5.1',
          quality: '720p', band: '720p', sizeBytes: 1900000000, seeders: 225,
          _url: 'magnet:?xt=urn:btih:hin720bbbb',
          audioTracks: [{ language: 'hin', codec: 'eac3', channels: 6, default: true }],
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: ['hin', 'eng'], qualityRank: 4, maxSizeGB: 10, preferAdaptive: true, quality: 'auto' } } },
  },
  {
    name: 'probe-fast-beats-probe-dead',
    world: { langs: ['hin', 'eng'] },
    item: {
      type: 'movie', title: 'Probe Case', durationMs: 7200000,
      sources: [
        {
          provider: 'yt', kind: 'torrent', label: 'Probe.Case.720p.Hindi',
          quality: '720p', band: '720p', sizeBytes: 1900000000, seeders: 225,
          _url: 'magnet:?xt=urn:btih:probedead720',
          audioTracks: [{ language: 'hin', codec: 'aac', channels: 2, default: true }],
          checked: true,
          probe: { ok: false, error: 'HTTP 403', latencyMs: 250, checkedAt: FIXED_NOW - 4000 },
        },
        {
          provider: 'cdn', kind: 'hls', label: 'Probe.Case.1080p.CDN',
          quality: '1080p', band: '1080p', sizeBytes: 4500000000,
          _url: 'https://cdn.example/e/master.m3u8',
          checked: true,
          probe: { ok: true, rateReliable: true, kbps: 9000, latencyMs: 180, seekable: true, checkedAt: FIXED_NOW - 4000 },
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: ['hin', 'eng'], qualityRank: 4, maxSizeGB: 10, preferAdaptive: true, quality: 'auto' } } },
  },
  {
    name: 'size-and-bitrate-caps-push-to-bottom',
    world: { langs: [] },
    item: {
      type: 'movie', title: 'Caps Case', durationMs: 3600000,
      sources: [
        {
          provider: 'yt', kind: 'torrent', label: 'Caps.1080p.Big',
          quality: '1080p', band: '1080p', sizeBytes: 6000000000, bitrateMbps: 8, seeders: 20,
          _url: 'magnet:?xt=urn:btih:caps1080big',
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Caps.720p.Small',
          quality: '720p', band: '720p', sizeBytes: 1500000000, bitrateMbps: 3, seeders: 30,
          _url: 'magnet:?xt=urn:btih:caps720small',
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: [], qualityRank: 3, maxSizeGB: 2, maxBitrateMbps: 4, preferAdaptive: false, quality: 'auto' } } },
  },
  {
    name: 'starved-swarm-boundary',
    world: { langs: [] },
    item: {
      type: 'movie', title: 'Swarm Case', durationMs: 3600000,
      sources: [
        {
          provider: 'yt', kind: 'torrent', label: 'Swarm.12', quality: '720p', band: '720p',
          sizeBytes: 2000000000, seeders: 12, _url: 'magnet:?xt=urn:btih:swarmtwelve',
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Swarm.5', quality: '720p', band: '720p',
          sizeBytes: 2000000000, seeders: 5, _url: 'magnet:?xt=urn:btih:swarmfive',
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Swarm.4', quality: '720p', band: '720p',
          sizeBytes: 2000000000, seeders: 4, _url: 'magnet:?xt=urn:btih:swarmfour',
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Swarm.0', quality: '720p', band: '720p',
          sizeBytes: 2000000000, seeders: 0, _url: 'magnet:?xt=urn:btih:swarmzero',
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: [], qualityRank: 3, maxSizeGB: 10, preferAdaptive: false, quality: 'auto' } } },
  },
  {
    name: 'probe-slow-vs-fast-headroom',
    world: { langs: [] },
    item: {
      type: 'movie', title: 'Probe Speed Case', durationMs: 7200000,
      sources: [
        {
          provider: 'cdn', kind: 'hls', label: 'Slow.1080p', quality: '1080p', band: '1080p',
          sizeBytes: 4000000000, _url: 'https://slow.example/s/master.m3u8',
          checked: true,
          probe: { ok: true, rateReliable: true, kbps: 1200, sampleMs: 2000, latencyMs: 300, checkedAt: FIXED_NOW - 5000 },
        },
        {
          provider: 'cdn', kind: 'hls', label: 'Fast.1080p', quality: '1080p', band: '1080p',
          sizeBytes: 4000000000, _url: 'https://fast.example/f/master.m3u8',
          checked: true,
          probe: { ok: true, rateReliable: true, kbps: 12000, latencyMs: 200, checkedAt: FIXED_NOW - 5000 },
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: [], qualityRank: 4, maxSizeGB: 10, preferAdaptive: false, quality: 'auto' } } },
  },
  {
    name: 'probe-disabled-parity',
    world: { langs: [], probeEnabled: false },
    item: {
      type: 'movie', title: 'Probe Off Case', durationMs: 3600000,
      sources: [
        {
          provider: 'yt', kind: 'torrent', label: 'Off.Healthy', quality: '720p', band: '720p',
          sizeBytes: 2000000000, seeders: 40, _url: 'magnet:?xt=urn:btih:offhealthy',
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Off.Dead', quality: '720p', band: '720p',
          sizeBytes: 2000000000, seeders: 0, _url: 'magnet:?xt=urn:btih:offdead',
        },
        {
          provider: 'cdn', kind: 'hls', label: 'Off.BadProbe', quality: '1080p', band: '1080p',
          sizeBytes: 3000000000, _url: 'https://cdn.example/off/master.m3u8',
          checked: true,
          probe: { ok: false, error: 'HTTP 403', latencyMs: 100, checkedAt: FIXED_NOW - 1000 },
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: [], qualityRank: 4, maxSizeGB: 10, preferAdaptive: false, quality: 'auto' } } },
  },
  {
    name: 'debridge-cache-and-backed-bonus',
    world: { langs: [], accountKnowsHashes: ['c'.repeat(40)] },
    item: {
      type: 'movie', title: 'Debridge Case', durationMs: 3600000,
      sources: [
        {
          provider: 'yt', kind: 'torrent', label: 'Debrid.Plain', quality: '720p', band: '720p',
          sizeBytes: 1500000000, seeders: 3, _url: 'magnet:?xt=urn:btih:plaincopy',
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Debrid.Cached', quality: '720p', band: '720p',
          sizeBytes: 1500000000, seeders: 3,
          infoHash: 'c'.repeat(40), _url: 'magnet:?xt=urn:btih:' + 'c'.repeat(40),
        },
        {
          provider: 'debrid', kind: 'torrent', label: 'Debrid.Backed', quality: '720p', band: '720p',
          sizeBytes: 1500000000, seeders: 3, _addonDebridBacked: true, _url: 'magnet:?xt=urn:btih:backedcopy',
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: [], qualityRank: 3, maxSizeGB: 10, preferAdaptive: false, quality: 'auto' } } },
  },
  {
    name: 'audio-fallback-steps',
    world: { langs: ['hin', 'eng', 'pan'] },
    item: {
      type: 'movie', title: 'Audio Fallback Case', durationMs: 3600000,
      sources: [
        {
          provider: 'yt', kind: 'torrent', label: 'Audio.First.Hindi', quality: '720p', band: '720p',
          sizeBytes: 2000000000, seeders: 50, _url: 'magnet:?xt=urn:btih:audiofirsthin',
          audioTracks: [{ language: 'hin', codec: 'aac', channels: 2, default: true }],
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Audio.Multi.HinEng', quality: '720p', band: '720p',
          sizeBytes: 2000000000, seeders: 50, _url: 'magnet:?xt=urn:btih:audiomultihineng',
          audioTracks: [
            { language: 'hin', codec: 'aac', channels: 2, default: true },
            { language: 'eng', codec: 'aac', channels: 2 },
          ],
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Audio.Second.English', quality: '720p', band: '720p',
          sizeBytes: 2000000000, seeders: 50, _url: 'magnet:?xt=urn:btih:audiosecondeng',
          audioTracks: [{ language: 'eng', codec: 'aac', channels: 2, default: true }],
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Audio.Third.Punjabi', quality: '720p', band: '720p',
          sizeBytes: 2000000000, seeders: 50, _url: 'magnet:?xt=urn:btih:audiothirdpan',
          audioTracks: [{ language: 'pan', codec: 'aac', channels: 2, default: true }],
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Audio.Wrong.Russian', quality: '720p', band: '720p',
          sizeBytes: 2000000000, seeders: 50, _url: 'magnet:?xt=urn:btih:audiowrongrus',
          audioTracks: [{ language: 'rus', codec: 'aac', channels: 2, default: true }],
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: ['hin', 'eng', 'pan'], qualityRank: 3, maxSizeGB: 10, preferAdaptive: false, quality: 'auto' } } },
  },
  {
    name: 'quality-tier-pick',
    world: { langs: [] },
    item: {
      type: 'movie', title: 'Tier Case', durationMs: 3600000,
      sources: [
        {
          provider: 'yt', kind: 'torrent', label: 'Tier.720p', quality: '720p', band: '720p',
          sizeBytes: 1500000000, seeders: 50, _url: 'magnet:?xt=urn:btih:tier720p',
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Tier.1080p', quality: '1080p', band: '1080p',
          sizeBytes: 3000000000, seeders: 30, _url: 'magnet:?xt=urn:btih:tier1080p',
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: [], qualityRank: 4, maxSizeGB: 10, preferAdaptive: false, quality: 'auto' } }, qualityTier: '720p' },
  },
  {
    name: 'lowest-quality-preference',
    world: { langs: [] },
    item: {
      type: 'movie', title: 'Lowest Case', durationMs: 3600000,
      sources: [
        {
          provider: 'yt', kind: 'torrent', label: 'Lowest.360p', quality: '360p', band: '360p',
          sizeBytes: 1000000000, seeders: 40, _url: 'magnet:?xt=urn:btih:lowest360p',
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Lowest.1080p', quality: '1080p', band: '1080p',
          sizeBytes: 4000000000, seeders: 40, _url: 'magnet:?xt=urn:btih:lowest1080p',
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: [], quality: 'lowest', maxSizeGB: 10, preferAdaptive: false, qualityRank: 4 } } },
  },
  {
    name: 'grade-penalty-cam-vs-web',
    world: { langs: [] },
    item: {
      type: 'movie', title: 'Grade Case', durationMs: 3600000,
      sources: [
        {
          provider: 'yt', kind: 'torrent', label: 'Grade.Web', quality: '1080p', band: '1080p',
          sizeBytes: 3000000000, seeders: 40, gradeName: 'WEB', gradeRank: 5, _url: 'magnet:?xt=urn:btih:gradeweb',
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Grade.Cam', quality: '1080p', band: '1080p',
          sizeBytes: 3000000000, seeders: 40, gradeName: 'CAM', gradeRank: 1, _url: 'magnet:?xt=urn:btih:gradecam',
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: [], qualityRank: 4, maxSizeGB: 10, preferAdaptive: false, quality: 'auto' } } },
  },
  {
    name: 'web-link-never-wins',
    world: { langs: [] },
    item: {
      type: 'movie', title: 'Web Link Case', durationMs: 3600000,
      sources: [
        {
          provider: 'watchhub', kind: 'link', label: 'Prime Video',
          link: 'https://www.primevideo.com/detail/abc', quality: '1080p', band: '1080p',
        },
        {
          provider: 'yt', kind: 'torrent', label: 'WebLink.720p.Torrent', quality: '720p', band: '720p',
          sizeBytes: 2000000000, seeders: 50, _url: 'magnet:?xt=urn:btih:weblink720',
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: [], qualityRank: 4, maxSizeGB: 10, preferAdaptive: false, quality: 'auto' } } },
  },
  {
    name: 'dead-sick-freshfail-hosts',
    world: {
      langs: [],
      deadHosts: ['dead.example'],
      sickHosts: ['sick.example'],
      freshFails: [{ who: { url: 'https://fine.example/c.mp4' }, info: { mbps: 0, needMbps: 4 } }],
    },
    item: {
      type: 'movie', title: 'Host Case', durationMs: 3600000,
      sources: [
        {
          provider: 'addon', label: 'Hosts.Dead', quality: '720p', band: '720p', sizeBytes: 2000000000,
          url: 'https://dead.example/a.mp4', _url: 'https://dead.example/a.mp4',
        },
        {
          provider: 'addon', label: 'Hosts.Sick', quality: '720p', band: '720p', sizeBytes: 2000000000,
          url: 'https://sick.example/b.mp4', _url: 'https://sick.example/b.mp4',
        },
        {
          provider: 'addon', label: 'Hosts.FreshFail', quality: '720p', band: '720p', sizeBytes: 2000000000,
          url: 'https://fine.example/c.mp4', _url: 'https://fine.example/c.mp4',
        },
        {
          provider: 'addon', label: 'Hosts.Clean', quality: '720p', band: '720p', sizeBytes: 2000000000,
          url: 'https://clean.example/d.mp4', _url: 'https://clean.example/d.mp4',
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: [], qualityRank: 3, maxSizeGB: 10, preferAdaptive: false, quality: 'auto' } } },
  },
  {
    name: 'live-channel-watched-feed',
    world: { langs: [], liveHealth: { 'ch:live:example': { ok: true, url: 'https://live.example/feed1.m3u8', latencyMs: 120 } } },
    item: {
      type: 'channel', identity: 'ch:live:example', title: 'Live One',
      sources: [
        {
          provider: 'live', kind: 'hls', label: 'Live.Feed1', quality: '720p', band: '720p',
          _url: 'https://live.example/feed1.m3u8',
        },
        {
          provider: 'live', kind: 'hls', label: 'Live.Feed2', quality: '720p', band: '720p',
          _url: 'https://live.example/feed2.m3u8',
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: [], qualityRank: 4, maxSizeGB: 10, preferAdaptive: false, quality: 'auto' } } },
  },
  {
    name: 'live-channel-unreachable-feed',
    world: { langs: [], liveHealth: { 'ch:live:example': { ok: false, error: 'ETIMEDOUT' } } },
    item: {
      type: 'channel', identity: 'ch:live:example', title: 'Live One',
      sources: [
        {
          provider: 'live', kind: 'hls', label: 'Live.Feed1', quality: '720p', band: '720p',
          _url: 'https://live.example/feed1.m3u8',
        },
        {
          provider: 'live', kind: 'hls', label: 'Live.Feed2', quality: '720p', band: '720p',
          _url: 'https://live.example/feed2.m3u8',
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: [], qualityRank: 4, maxSizeGB: 10, preferAdaptive: false, quality: 'auto' } } },
  },
  {
    name: 'stale-probe-and-unmeasured',
    world: { langs: [] },
    item: {
      type: 'movie', title: 'Stale Case', durationMs: 3600000,
      sources: [
        {
          provider: 'cdn', kind: 'hls', label: 'Stale.1080p', quality: '1080p', band: '1080p',
          sizeBytes: 4000000000, _url: 'https://stale.example/s/master.m3u8',
          checked: true,
          probe: { ok: true, rateReliable: true, kbps: 6000, latencyMs: 100, checkedAt: FIXED_NOW - 300000 },
        },
        {
          provider: 'addon', label: 'Stale.NoUrl', quality: '720p', band: '720p', checked: false,
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: [], qualityRank: 4, maxSizeGB: 10, preferAdaptive: false, quality: 'auto' } } },
  },
  {
    name: 'tie-break-size-peers-risk',
    world: { langs: ['eng'] },
    item: {
      type: 'movie', title: 'Tie Case', durationMs: 3600000,
      sources: [
        {
          provider: 'yt', kind: 'torrent', label: 'Tie.C.FewPeers', quality: '720p', band: '720p',
          sizeBytes: 2000000000, seeders: 50, risk: '9.9x', _langs: ['eng'], _url: 'magnet:?xt=urn:btih:tiecfewpeers',
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Tie.B.Risky', quality: '720p', band: '720p',
          sizeBytes: 2000000000, seeders: 80, risk: '9.9x', _langs: ['eng'], _url: 'magnet:?xt=urn:btih:tiebrisky',
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Tie.A.Safe', quality: '720p', band: '720p',
          sizeBytes: 2000000000, seeders: 80, risk: '2.0x', _langs: ['eng'], _url: 'magnet:?xt=urn:btih:tieasafe',
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: ['eng'], qualityRank: 3, maxSizeGB: 10, preferAdaptive: false, quality: 'auto' } } },
  },
  {
    name: 'manifest-probe-and-slow-start',
    world: { langs: [] },
    item: {
      type: 'movie', title: 'Manifest Case', durationMs: 3600000,
      sources: [
        {
          provider: 'cdn', kind: 'hls', label: 'Manifest.1080p', quality: '1080p', band: '1080p',
          sizeBytes: 2000000000, _url: 'https://cdn.example/m/master.m3u8',
          checked: true,
          probe: { ok: true, rateReliable: false, bytes: 400, latencyMs: 1500, seekable: true, checkedAt: FIXED_NOW - 1000 },
        },
        {
          provider: 'cdn', kind: 'hls', label: 'Unmeasured.1080p', quality: '1080p', band: '1080p',
          sizeBytes: 2000000000, _url: 'https://cdn.example/u/master.m3u8',
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: [], qualityRank: 4, maxSizeGB: 10, preferAdaptive: false, quality: 'auto' } } },
  },
  {
    name: 'hard-constraints-keep-everything-listed',
    world: { langs: ['hin'] },
    item: {
      type: 'movie', title: 'Hard Constraints Case', durationMs: 3600000,
      sources: [
        {
          provider: 'yt', kind: 'torrent', label: 'Hard.English.Big', quality: '1080p', band: '1080p',
          sizeBytes: 2000000000, seeders: 30, _langs: ['eng'], _url: 'magnet:?xt=urn:btih:hardenglishbig',
        },
        {
          provider: 'service', kind: 'link', label: 'Service page', link: 'https://service.example/watch',
          quality: '720p', band: '720p', _langs: ['hin'],
        },
        {
          provider: 'yt', kind: 'torrent', label: 'Hard.Hindi.Small', quality: '480p', band: '480p',
          sizeBytes: 700000000, seeders: 40, _langs: ['hin'], _url: 'magnet:?xt=urn:btih:hardhindismall',
        },
      ],
    },
    ctx: { profile: { prefs: { audioLanguages: ['hin'], qualityRank: 3, maxSizeGB: 1, preferAdaptive: false, quality: 'auto' } } },
  },
];