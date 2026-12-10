'use strict';
/*
 * Curated Kids YouTube, moved from the predecessor addon file.
 *
 * An allow-list of *channels*, never a search: the kids row is built from these channels' own recent
 * uploads, so nothing outside the list can reach a child. Videos are resolved to a playable URL at
 * play time, because YouTube URLs are signed and expire within hours. Measured on the hub:
 * extraction needs a JS runtime **and** the android client, otherwise every request fails the bot
 * check ("This video is not available") — that is why play() passes
 *   --js-runtimes node:<node> --extractor-args youtube:player_client=android
 * (the `node:` prefix is required — a bare path is rejected as an unsupported runtime), as the
 * single-file addon did (YT_BIN / YT_JS / YT_CLIENT env override the binaries).
 *
 * Legacy addon ids stay `ytv___<vid>`, so the TV's installed addon is unaffected.
 * Hub identity for a video is `yt:<vid>` (the §1 merge key; a video has no year to slug).
 */

const { execFile } = require('child_process');
const { check } = require('../core/probe');
const { binary: YT_BIN, node: YT_JS } = require('../core/youtube-runtime');

const PROVIDER_ID = 'kids-yt';
const YT_CATALOG_ID = 'yt_kids';
const YT_PREFIX = 'ytv___';
const YT_CLIENT = process.env.YT_CLIENT || 'android';
const YT_MAX_PER_CHANNEL = Math.max(1, Math.min(50, Math.trunc(Number(process.env.YT_MAX)) || 10));
// Channel IDs stay with the approved creator even when a public handle is renamed or reused.
const DEFAULT_CHANNEL_IDS = [
  'UCbCmjCuTUZos6Inko4u57UQ', // Cocomelon
  'UCBnZ16ahKA2DZ_T5W0FPUXg', // ChuChu TV
  'UCLsooMJoIpl_7ux2jvdPB-Q', // Super Simple Songs
  'UCcdwLMPsaU2ezNSJU1nFoBQ', // Pinkfong
  'UC1ciY6kR3yj3kaKZ6R7ewAg', // Infobells Hindi
  'UCiBigY9XM-HaOxUc269ympg', // Green Gold TV, Chhota Bheem's official publisher
  'UC8kK71g3QnsV1bEZOYQTTwg', // Punjabi Toons
];
const YT_CHANNELS = (process.env.YT_CHANNELS === undefined
  ? DEFAULT_CHANNEL_IDS.map((id) => `https://www.youtube.com/channel/${id}/videos`)
  : process.env.YT_CHANNELS.split(',').map((s) => s.trim()).filter(Boolean));
const REFRESH_MS = 6 * 60 * 60 * 1000;
const UA = 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 ScenixHub/1.0';
// The ladder the old addon offered on the legacy surface: 720p then 480p, both mp4.
const LADDER = [['720p', 'b[ext=mp4][height<=720]/b[ext=mp4]/b'], ['480p', 'b[ext=mp4][height<=480]/b']];

let ytVideos = []; // {vid, title, channel, poster}
let ytError = null;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const PROGRESSIVE_TTL_MS = 4 * 60 * 1000;
const progressiveStreams = new Map();

function ytExec(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(YT_BIN, args, { timeout: timeoutMs || 90000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !err.code && stderr) err.message = stderr.trim().split('\n').at(-1) || err.message;
      if (err) return reject(err);
      resolve(stdout);
    });
  });
}

async function refreshChannel(url) {
  const handle = (url.match(/@([^/]+)/) || [])[1] || '';
  const answer = JSON.parse(await ytExec(
    ['--flat-playlist', '--playlist-end', String(YT_MAX_PER_CHANNEL), '-J', '--', url], 30000));
  const channelId = CHANNEL_ID.test(answer.channel_id) ? answer.channel_id : '';
  const expected = /\/channel\/(UC[A-Za-z0-9_-]{22})(?:\/|$)/.exec(url)?.[1];
  if (expected && channelId !== expected) throw new Error('the video feed names a different channel');
  const channel = answer.channel || answer.uploader || handle;
  return (answer.entries || []).filter((entry) => entry && VIDEO_ID.test(entry.id)
    && entry.is_live !== true && entry.live_status !== 'is_upcoming' &&
    !['private', 'needs_auth', 'subscriber_only', 'premium_only', 'unlisted'].includes(entry.availability))
    .map((entry) => ({
      vid: entry.id,
      title: entry.title || entry.id,
      channel: channel || entry.channel || entry.uploader || '',
      channelId,
      poster: 'https://i.ytimg.com/vi/' + entry.id + '/hqdefault.jpg',
      durationMs: Number(entry.duration) > 0 ? Math.round(entry.duration * 1000) : null,
    }));
}

let catalogRefresh = null;
let channelVideos = new Map();

async function refreshYouTube() {
  if (!YT_CHANNELS.length) return;
  if (catalogRefresh) return catalogRefresh;
  catalogRefresh = (async () => {
    let failures = 0;
    const update = new Map(channelVideos);
    const width = 3;
    for (let start = 0; start < YT_CHANNELS.length; start += width) {
      const batch = YT_CHANNELS.slice(start, start + width);
      const answers = await Promise.allSettled(batch.map(refreshChannel));
      for (const [index, answer] of answers.entries()) {
        if (answer.status === 'fulfilled') update.set(batch[index], answer.value);
        else {
          failures++;
          const reason = answer.reason.code === 'ENOENT' ? 'yt-dlp is missing' :
            (answer.reason.killed ? 'channel timed out' : 'channel lookup failed');
          console.error(new Date().toISOString(), 'youtube', batch[index], 'failed:', reason);
        }
      }
      const seen = new Set();
      const grouped = YT_CHANNELS.map((url) => update.get(url) || []);
      const videos = [];
      for (let position = 0; position < YT_MAX_PER_CHANNEL; position++) {
        for (const channel of grouped) {
          const video = channel[position];
          if (!video || seen.has(video.vid)) continue;
          seen.add(video.vid);
          videos.push(video);
        }
      }
      ytVideos = videos;
    }
    channelVideos = update;
    ytError = failures ? `${failures} channel lookup(s) failed` : null;
    console.log(new Date().toISOString(), 'youtube catalog:', ytVideos.length, 'videos from',
      YT_CHANNELS.length, 'configured channels', ytError ? '- ' + ytError : '');
  })().finally(() => { catalogRefresh = null; });
  return catalogRefresh;
}

function findVideo(remoteId) {
  return ytVideos.find((x) => YT_PREFIX + x.vid === remoteId);
}

function ytMeta(v) {
  return {
    id: YT_PREFIX + v.vid,
    type: 'tv',
    name: v.title,
    poster: v.poster,
    background: v.poster,
    posterShape: 'landscape',
    description: 'YouTube • ' + v.channel + ' • curated kids channel (no search, no recommendations)',
  };
}

// ---- hub §1 items -------------------------------------------------------------------------------

function hubItems(list) {
  return list.map((v) => ({
    identity: 'yt:' + v.vid,
    type: 'video',
    title: v.title,
    year: null,
    poster: v.poster,
    backdrop: v.poster,
    logo: null,
    match: null,
    maturity: null,
    durationMs: v.durationMs,
    languages: null, // yt-dlp flat-playlist gives no language: unknown, so the language rule keeps it
    genres: ['Kids'],
    addedAt: null,
    releasedAt: null,
    inCinemas: false,
    live: null,
    progress: null,
    tubeChannel: v.channelId && v.channel ? { id: v.channelId, name: v.channel } : null,
    sources: [{
      provider: 'youtube', // what the client renders: a transport word, not our plugin name
      _addon: PROVIDER_ID,
      _noCushion: true,
      label: 'YouTube',
      kind: 'http',
      quality: null,
      sizeBytes: null,
      risk: null,
    }],
  }));
}

async function resolveStream(vid, fmt, timeoutMs = 90000) {
  const watch = 'https://www.youtube.com/watch?v=' + vid;
  const url = (await ytExec(['--js-runtimes', 'node:' + YT_JS, '--extractor-args',
    'youtube:player_client=' + YT_CLIENT, '-f', fmt, '-g', watch], timeoutMs)).trim().split('\n')[0];
  if (!/^https?:\/\//.test(url)) throw new Error('no url from yt-dlp');
  return url;
}

async function progressiveStream(vid, maxHeight) {
  const format = `b[ext=mp4][vcodec^=avc1][acodec^=mp4a][height<=${maxHeight}]`;
  const watch = 'https://www.youtube.com/watch?v=' + vid;
  const item = JSON.parse(await ytExec(['--js-runtimes', 'node:' + YT_JS, '--extractor-args',
    'youtube:player_client=' + YT_CLIENT, '--no-playlist', '-f', format, '-J', '--', watch], 5500));
  const url = new URL(item.url);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.googlevideo.com') ||
      item.ext !== 'mp4' || !String(item.vcodec).startsWith('avc1') || !String(item.acodec).startsWith('mp4a')) {
    throw new Error('no browser-compatible progressive stream');
  }
  const declaredExpiry = Number(url.searchParams.get('expire')) * 1000;
  const expiresAt = declaredExpiry > Date.now() ? Math.min(declaredExpiry, Date.now() + PROGRESSIVE_TTL_MS)
    : Date.now() + PROGRESSIVE_TTL_MS;
  const headers = { Referer: 'https://www.youtube.com/', 'User-Agent': UA };
  const probe = await check(url.href, headers, { timeoutMs: 2200, maxBytes: 2048 });
  if (!probe.ok) throw new Error(probe.reason || 'YouTube media did not respond');
  return { url: url.href, headers, kind: 'http', expiresAt, probe, progressiveMp4: true,
    videoCodec: 'h264', heightPx: Number(item.height) || null,
    durationMs: Math.round((Number(item.duration) || 0) * 1000) || null };
}

module.exports = {
  id: PROVIDER_ID,
  name: 'Curated kids YouTube',
  native: true,
  kind: 'video',
  priority: 20,
  namespaces: ['yt:'],

  // Same warmup schedule as the old addon: first sweep 5 s after boot, then every 6 h.
  start() {
    setTimeout(() => refreshYouTube(), 5000).unref();
    const t = setInterval(() => refreshYouTube(), REFRESH_MS);
    if (t.unref) t.unref();
  },
  // The legacy surface must NOT wait for a YouTube sweep (the old addon never did either).
  async ensure() {},

  async catalogs() {
    return [{ id: YT_CATALOG_ID, name: 'Kids YouTube (curated channels)', extra: ['search'] }];
  },

  /** Cache-only: [] until the first YouTube sweep lands. */
  async catalog(catalogId, extra = {}) {
    if (catalogId !== YT_CATALOG_ID) return [];
    let list = ytVideos;
    const search = (extra.search || '').toLowerCase();
    if (search) list = list.filter((v) => (v.title + ' ' + v.channel).toLowerCase().includes(search));
    const items = hubItems(list);
    return Number.isFinite(extra.limit) ? items.slice(0, extra.limit) : items;
  },

  async meta(identity) {
    if (!identity || !String(identity).startsWith('yt:')) return null;
    const v = ytVideos.find((x) => 'yt:' + x.vid === identity);
    return v ? hubItems([v])[0] : null;
  },

  /** Resolve a signed googlevideo URL now — they expire within hours. */
  async play(identity, _source, opts = {}) {
    const vid = String(identity || '').replace(/^yt:/, '');
    if (!VIDEO_ID.test(vid) || !findVideo(YT_PREFIX + vid)) return null;
    const maxHeight = Math.max(144, Math.min(720, Number(opts.maxHeight) || 720));
    const key = `${vid}:${maxHeight}`;
    const previous = progressiveStreams.get(key);
    if (!opts.reprobe && previous?.expiresAt > Date.now() + 3000) return { ...previous.stream };
    if (previous?.pending) return previous.pending.then((result) => result && { ...result });
    const pending = progressiveStream(vid, maxHeight).then((stream) => {
      progressiveStreams.set(key, { stream, expiresAt: stream.expiresAt });
      return stream;
    }, () => {
      progressiveStreams.delete(key);
      return null;
    });
    progressiveStreams.set(key, { pending });
    if (progressiveStreams.size > 256) progressiveStreams.delete(progressiveStreams.keys().next().value);
    const stream = await pending;
    return stream && { ...stream };
  },

  stats() {
    return { videos: ytVideos.length, channels: YT_CHANNELS.length, error: ytError, bin: YT_BIN };
  },

  // ---- legacy addon compatibility (byte-compatible with iptv-india-addon.js) ------------------
  legacy: {
    idPrefixes: [YT_PREFIX],
    catalogIds: [YT_CATALOG_ID],
    manifestPart() {
      return {
        resources: [
          { name: 'catalog', types: ['tv'], idPrefixes: [YT_CATALOG_ID] },
          { name: 'meta', types: ['tv'], idPrefixes: [YT_PREFIX] },
          { name: 'stream', types: ['tv'], idPrefixes: [YT_PREFIX] },
        ],
        catalogs: [
          {
            type: 'tv',
            id: YT_CATALOG_ID,
            name: 'Kids YouTube (curated channels)',
            extra: [{ name: 'search', isRequired: false }],
          },
        ],
        idPrefixes: [YT_PREFIX],
      };
    },
    async catalog(type, catId, extra) {
      if (type !== 'tv' || catId !== YT_CATALOG_ID) return null;
      const search = (extra.get('search') || '').toLowerCase();
      const limit = Number(extra.get('limit') || 1000);
      const list = search
        ? ytVideos.filter((v) => (v.title + ' ' + v.channel).toLowerCase().includes(search))
        : ytVideos;
      return { status: 200, body: { metas: list.slice(0, limit).map(ytMeta) } };
    },
    async meta(remoteId) {
      const v = findVideo(remoteId);
      // Old behaviour: 200 even when the video is not (or no longer) in the curated list.
      // Both shapes ride along: `meta` for the predecessor addon, `metas` for spec clients.
      const meta = v ? ytMeta(v) : null;
      return { status: 200, body: { meta, metas: meta ? [meta] : [] } };
    },
    async stream(remoteId) {
      const v = findVideo(remoteId);
      if (!v) return { status: 200, body: { streams: [] } };
      const vid = remoteId.slice(YT_PREFIX.length);
      const resolved = await Promise.all(LADDER.map(async ([label, fmt]) => {
        try {
          const url = await resolveStream(vid, fmt);
          return {
            name: 'YouTube • ' + label + (v ? ' • ' + v.channel : ''),
            title: 'YouTube ' + label + (v ? ' • ' + v.channel : ''),
            url,
            behaviorHints: {
              notWebReady: true,
              bingeGroup: 'yt-' + vid + '-' + label,
              proxyHeaders: { request: { Referer: 'https://www.youtube.com/', 'User-Agent': UA } },
            },
          };
        } catch (e) {
          console.error(new Date().toISOString(), 'yt stream', vid, label, 'failed:',
            String(e.message).slice(0, 90));
          return null;
        }
      }));
      return { status: 200, body: { streams: resolved.filter(Boolean) } };
    },
  },
};
