'use strict';

const http = require('http');
const https = require('https');
const { randomBytes } = require('crypto');
const { pipeline } = require('stream/promises');
const transport = require('./addons').util;

const sources = new Map();
const PREFIX = '/app/v1/hls-source/';
const SOURCE_RE = /^\/app\/v1\/hls-source\/([a-f0-9]{36})\/(index\.m3u8|r[0-2]\.m3u8|a\d{1,2}\.m3u8|\d+\.(?:ts|mp4|m4s))$/;
const IDLE_MS = 90 * 60 * 1000;
const PLAYLIST_LIMIT = 1024 * 1024;
const MAX_SEGMENTS = 5000;
const MAX_RELAY_FILES = 40000;
const EXTRA_VARIANT_MS = 850;
const sourceTags = /^#EXT(?:INF:|-X-(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY|DISCONTINUITY-SEQUENCE|PLAYLIST-TYPE|INDEPENDENT-SEGMENTS|ENDLIST)(?::|$))/;

class UnsupportedPlaylist extends Error {}

function httpUrl(url, base) {
  const address = new URL(url, base);
  if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password) {
    throw new Error('unsupported HLS resource address');
  }
  return address;
}

async function open(initial, source, deadline, range) {
  let url = httpUrl(initial);
  for (let hop = 0; hop <= 3; hop++) {
    const budget = deadline - Date.now();
    if (budget <= 0) throw new Error('HLS source timed out');
    const pinned = await transport.resolvePublicAddresses(url.href, budget);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('HLS source timed out');
    const res = await new Promise((resolve, reject) => {
      const library = url.protocol === 'https:' ? https : http;
      const req = library.get(url, {
        lookup: transport.pinnedLookup(pinned),
        headers: {
          'Accept-Encoding': 'identity',
          ...(url.origin === source.origin ? source.headers : {}),
          ...(range ? { Range: range } : {}),
        },
        signal: AbortSignal.timeout(remaining),
      }, resolve);
      req.once('error', reject);
    });
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      const next = httpUrl(res.headers.location, url);
      res.destroy();
      url = next;
      continue;
    }
    if (res.statusCode !== 200 && res.statusCode !== 206) {
      const status = res.statusCode;
      res.destroy();
      throw new Error('HLS source HTTP ' + status);
    }
    return { res, url: url.href };
  }
  throw new Error('too many HLS redirects');
}

async function read(res, maxBytes, prefix = false) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (!prefix && size > maxBytes) throw new Error('HLS playlist is too large');
    chunks.push(chunk);
    if (prefix && size >= maxBytes) break;
  }
  return Buffer.concat(chunks, size).subarray(0, maxBytes);
}

async function playlist(url, source, deadline) {
  const reply = await open(url, source, deadline);
  const body = (await read(reply.res, PLAYLIST_LIMIT)).toString('utf8').trim();
  if (!body.startsWith('#EXTM3U')) throw new Error('source did not return an HLS playlist');
  return { lines: body.split(/\r?\n/).map((line) => line.trim()).filter(Boolean), url: reply.url };
}

function renditions({ lines, url }) {
  return lines.flatMap((line, index) => {
    if (!line.startsWith('#EXT-X-STREAM-INF:')) return [];
    const uri = lines[index + 1];
    if (!uri || uri.startsWith('#')) return [];
    const attributes = line.slice('#EXT-X-STREAM-INF:'.length);
    const bandwidth = Number(/(?:^|,)BANDWIDTH=(\d+)(?:,|$)/.exec(attributes)?.[1]);
    const [, width, height] = /(?:^|,)RESOLUTION=(\d+)x(\d+)(?:,|$)/.exec(attributes) || [];
    const codecs = /(?:^|,)CODECS="([a-zA-Z0-9., -]+)"/.exec(attributes)?.[1];
    const audioGroup = /(?:^|,)AUDIO="([^"]+)"/.exec(attributes)?.[1];
    try {
      return [{ url: httpUrl(uri, url).href, bandwidth, width: Number(width), height: Number(height), codecs, audioGroup }];
    } catch (error) {
      return [];
    }
  });
}

function codecSignature(codecs) {
  return codecs.toLowerCase().split(',').map((raw) => {
    const codec = raw.trim();
    // H.264 levels usually rise with resolution. The profile and constraint flags still have to match.
    return /^avc[13]\.[0-9a-f]{6}$/.test(codec) ? codec.slice(0, -2) : codec;
  }).sort().join(',');
}

function adaptiveRenditions(all, options) {
  const quality = new Map();
  const maxBandwidth = options.maxBitrateMbps ? options.maxBitrateMbps * 1e6 : Infinity;
  for (const variant of all) {
    if (!variant.width || !variant.height || !variant.codecs || !Number.isSafeInteger(variant.bandwidth)
        || variant.bandwidth <= 0
        || variant.height > options.maxHeight || variant.bandwidth > maxBandwidth) continue;
    const hold = quality.get(variant.height);
    if (!hold || variant.bandwidth < hold.bandwidth) quality.set(variant.height, variant);
  }
  const sorted = [...quality.values()].sort((a, b) => a.height - b.height);
  if (!sorted.length) return sorted;
  const signature = codecSignature(sorted[0].codecs);
  const sameCodecs = sorted.filter((variant) => codecSignature(variant.codecs) === signature);
  if (sameCodecs.length <= 3) return sameCodecs;
  return [sameCodecs[0], sameCodecs[Math.floor(sameCodecs.length / 2)], sameCodecs.at(-1)];
}

function lookup(pathname) {
  const match = SOURCE_RE.exec(pathname);
  const source = match && sources.get(match[1]);
  if (!source || Date.now() - source.usedAt > IDLE_MS) return null;
  source.usedAt = Date.now();
  return { source, filename: match[2] };
}

async function checkMedia({ lines, url }, source, deadline) {
  if (lines.some((line) => line.startsWith('#EXT-X-STREAM-INF:'))) {
    throw new Error('too many nested HLS playlists');
  }
  if (!lines.includes('#EXT-X-ENDLIST')) throw new Error('HLS source did not return a complete movie playlist');
  if (lines.some((line) => /^#EXT-X-(?:KEY|BYTERANGE|PART|PRELOAD-HINT)/.test(line))) {
    throw new UnsupportedPlaylist('HLS source uses an unsupported segment format');
  }
  const openingSegments = lines.filter((line) => !line.startsWith('#')).slice(0, 2);
  if (!openingSegments.length) throw new Error('HLS source has no video segments');
  const formats = await Promise.all(openingSegments.map(async (uri) => {
    const segment = await open(httpUrl(uri, url).href, source, deadline, 'bytes=0-511');
    const bytes = await read(segment.res, 512, true);
    if (bytes.length > 376 && bytes[0] === 0x47 && bytes[188] === 0x47 && bytes[376] === 0x47) return 'ts';
    if (bytes.length > 8 && ['styp', 'moof', 'ftyp'].includes(bytes.toString('ascii', 4, 8))) return 'mp4';
    return null;
  }));
  const format = formats[0];
  if (!format || formats.some((candidate) => candidate !== format)) {
    throw new Error('HLS source did not return a playable video segment');
  }
  // Compare each segment boundary, including discontinuities, before advertising an in-place switch.
  const timeline = lines.flatMap((line) => {
    if (/^#EXT-X-(?:MEDIA-SEQUENCE|DISCONTINUITY)(?:-SEQUENCE)?(?::|$)/.test(line)) return [line];
    if (line.startsWith('#EXTINF:')) {
      const duration = Number.parseFloat(line.slice(8));
      if (!Number.isFinite(duration) || duration < 0) throw new Error('invalid HLS segment duration');
      return [Math.round(duration * 100)];
    }
    return [];
  });
  return { lines, url, format, timeline: JSON.stringify(timeline) };
}

function relayMedia({ lines, url, format }, base, files) {
  const output = ['#EXTM3U'];
  const offset = files.size;
  let seconds = 0;
  function entry(uri, ext) {
    if (files.size - offset >= MAX_SEGMENTS || files.size >= MAX_RELAY_FILES) {
      throw new Error('HLS source has too many segments');
    }
    const name = files.size + ext;
    files.set(name, httpUrl(uri, url).href);
    return base + name;
  }
  for (const line of lines) {
    if (!line.startsWith('#')) output.push(entry(line, format === 'ts' ? '.ts' : '.m4s'));
    else if (line.startsWith('#EXT-X-MAP:')) {
      const uri = /(?:^|,)URI="([^"]+)"/.exec(line.slice(11));
      if (format !== 'mp4' || !uri || line.includes('BYTERANGE=')) throw new Error('invalid HLS initialization segment');
      output.push('#EXT-X-MAP:URI="' + entry(uri[1], '.mp4') + '"');
    } else if (sourceTags.test(line)) {
      if (line.startsWith('#EXTINF:')) {
        const duration = Number.parseFloat(line.slice(8));
        if (!Number.isFinite(duration) || duration < 0) throw new Error('invalid HLS segment duration');
        seconds += duration;
        output.push('#EXTINF:' + duration + ',');
      } else output.push(line);
    }
  }
  if (!seconds) throw new Error('HLS source did not report a movie duration');
  return { manifest: output.join('\n') + '\n', durationMs: Math.round(seconds * 1000) };
}

function renditionTracks(initial, variant, languageOf) {
  const tracks = [];
  for (const line of initial.lines) {
    if (!line.startsWith('#EXT-X-MEDIA:') || tracks.length >= 24) continue;
    const fields = {};
    for (const match of line.slice(13).matchAll(/([A-Z-]+)=(?:"([^"]*)"|([^,]*))(?:,|$)/g)) {
      fields[match[1]] = match[2] ?? match[3];
    }
    if (fields.TYPE !== 'AUDIO' || fields['GROUP-ID'] !== variant.audioGroup || !fields.URI) continue;
    try {
      const url = httpUrl(fields.URI, initial.url).href;
      const language = languageOf(fields.LANGUAGE || 'und');
      const title = (fields.NAME || language).replace(/["\u0000-\u001f]/g, ' ').slice(0, 80);
      tracks.push({ url, title, language, id: 'a:' + (tracks.length + 1), default: fields.DEFAULT === 'YES' });
    } catch (error) { /* ignore unusable rendition addresses */ }
  }
  return tracks;
}

function bundle(source, token, files, manifests, lazy = new Map()) {
  return () => {
    const now = Date.now();
    for (const [id, candidate] of sources) {
      if (now - candidate.usedAt > IDLE_MS || sources.size >= 60) sources.delete(id);
    }
    sources.set(token, { ...source, files, manifests, lazy, usedAt: now });
  };
}

async function separateAudio(initial, variants, source, deadline, selection, deferPublish) {
  const maxBandwidth = selection.maxBitrateMbps ? selection.maxBitrateMbps * 1e6 : Infinity;
  const eligible = variants.filter((v) => v.audioGroup && Number.isSafeInteger(v.bandwidth)
    && v.bandwidth > 0 && v.bandwidth <= maxBandwidth);
  const variant = eligible.find((v) => v.height > 0 && v.height <= selection.maxHeight)
    || eligible.find((v) => !v.height);
  const tracks = variant ? renditionTracks(initial, variant, selection.languageOf) : [];
  if (!tracks.length) throw new UnsupportedPlaylist('HLS master has no playable separate audio');
  const chosen = tracks.find((track) => track.id === selection.trackId)
    || selection.languages.map((lang) => tracks.find((track) => track.language === lang)).find(Boolean)
    || tracks.find((track) => track.default) || tracks[0];
  const check = async (url, cutoff) => checkMedia(await playlist(url, source, cutoff), source, cutoff);
  const [video, audio] = await Promise.all([check(variant.url, deadline), check(chosen.url, deadline)]);
  const token = randomBytes(18).toString('hex');
  const base = PREFIX + token + '/';
  const files = new Map();
  const first = relayMedia(video, base, files);
  const firstAudio = relayMedia(audio, base, files);
  const aligned = (duration) => Math.abs(duration - first.durationMs) <= 4000;
  if (!aligned(firstAudio.durationMs)) throw new Error('HLS audio duration does not match the video');
  const manifests = new Map([['r0.m3u8', first.manifest]]);
  const lazy = new Map();
  const output = ['#EXTM3U', '#EXT-X-VERSION:6'];
  for (const [index, track] of tracks.entries()) {
    const name = 'a' + index + '.m3u8';
    if (track === chosen) manifests.set(name, firstAudio.manifest);
    else lazy.set(name, async () => {
      const media = await check(track.url, Date.now() + 8000);
      const resources = new Map(files);
      const relayed = relayMedia(media, base, resources);
      if (!aligned(relayed.durationMs)) throw new Error('HLS audio duration does not match the video');
      for (const [resource, url] of resources) files.set(resource, url);
      manifests.set(name, relayed.manifest);
    });
    const language = /^[a-z]{2,3}$/i.test(track.language) ? track.language : 'und';
    output.push('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="scenix-audio",NAME="' + track.title
      + '",LANGUAGE="' + language + '",DEFAULT=' + (track === chosen ? 'YES' : 'NO')
      + ',AUTOSELECT=YES,URI="' + base + name + '"');
  }
  const resolution = variant.width > 0 && variant.height > 0
    ? ',RESOLUTION=' + variant.width + 'x' + variant.height : '';
  const codecs = variant.codecs ? ',CODECS="' + variant.codecs + '"' : '';
  output.push('#EXT-X-STREAM-INF:BANDWIDTH=' + variant.bandwidth + resolution + codecs + ',AUDIO="scenix-audio"',
    base + 'r0.m3u8');
  manifests.set('index.m3u8', output.join('\n') + '\n');
  const publish = bundle(source, token, files, manifests, lazy);
  if (!deferPublish) publish();
  return { path: base + 'index.m3u8', format: video.format, durationMs: first.durationMs,
    alternateAudio: tracks.map(({ id, title, language }) => ({ id, title, language, default: id === chosen.id })),
    ...(deferPublish ? { publish } : {}) };
}

async function prepare(url, headers, budgetMs, adaptation, deferPublish = false, selection = null) {
  const deadline = Date.now() + budgetMs;
  const source = { origin: httpUrl(url).origin, headers };
  const initial = await playlist(url, source, deadline);
  const master = initial.lines.some((line) => line.startsWith('#EXT-X-STREAM-INF:'));
  const variants = master ? renditions(initial) : [];
  if (master && !variants.length) throw new Error('HLS master has no video rendition');
  if (master && initial.lines.some((line) => /^#EXT-X-MEDIA:.*(?:TYPE=AUDIO|TYPE=SUBTITLES)/.test(line))) {
    if (selection && variants.some((variant) => variant.audioGroup)) {
      return separateAudio(initial, variants, source, deadline, selection, deferPublish);
    }
    throw new UnsupportedPlaylist('HLS master requires separate renditions');
  }
  let playable;
  const canAdapt = adaptation && initial.lines.includes('#EXT-X-INDEPENDENT-SEGMENTS')
    && !initial.lines.some((line) => line.startsWith('#EXT-X-MEDIA:'));
  const adaptive = canAdapt ? adaptiveRenditions(variants, adaptation) : [];
  if (adaptive.length) {
    const results = await Promise.allSettled(adaptive.map(async (variant, index) => {
      const limit = index === 0 ? deadline : Math.min(deadline, Date.now() + EXTRA_VARIANT_MS);
      const media = await checkMedia(await playlist(variant.url, source, limit), source, limit);
      return { media, variant };
    }));
    playable = results.filter((result) => result.status === 'fulfilled').map((result) => result.value);
    if (!playable.length) throw results[0].reason;
    const first = playable[0].media;
    playable = playable.filter(({ media }) => media.timeline === first.timeline && media.format === first.format);
  } else {
    const picked = master ? await playlist(variants[0].url, source, deadline) : initial;
    playable = [{ media: await checkMedia(picked, source, deadline) }];
  }

  const token = randomBytes(18).toString('hex');
  const base = PREFIX + token + '/';
  let files = new Map();
  const manifests = new Map();
  const first = relayMedia(playable[0].media, base, files);
  const relayed = [{ manifest: first.manifest, variant: playable[0].variant }];
  for (const { media, variant } of playable.slice(1)) {
    const resources = new Map(files);
    try {
      const next = relayMedia(media, base, resources);
      files = resources;
      relayed.push({ manifest: next.manifest, variant });
    } catch (error) { /* the opening rendition can still play */ }
  }
  const mediaName = relayed.length > 1 ? 'r0.m3u8' : 'index.m3u8';
  manifests.set(mediaName, first.manifest);
  if (relayed.length > 1) {
    const output = ['#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-INDEPENDENT-SEGMENTS'];
    relayed.forEach(({ manifest, variant }, index) => {
      const filename = 'r' + index + '.m3u8';
      if (index > 0) manifests.set(filename, manifest);
      output.push('#EXT-X-STREAM-INF:BANDWIDTH=' + variant.bandwidth + ',RESOLUTION=' + variant.width + 'x'
        + variant.height + ',CODECS="' + variant.codecs + '"', base + filename);
    });
    manifests.set('index.m3u8', output.join('\n') + '\n');
  }
  const publish = bundle(source, token, files, manifests);
  if (!deferPublish) publish();
  const { format } = playable[0].media;
  const path = base + mediaName;
  return { path, probePath: format === 'ts' ? base + '0.ts' : path, format, durationMs: first.durationMs,
    ...(deferPublish ? { publish } : {}),
    adaptive: relayed.length > 1 ? {
      path: base + 'index.m3u8', variants: relayed.map(({ variant }) => variant.height),
      initialHeight: relayed[0].variant.height,
    } : null };
}

function isLocalManifest(target, localOrigin) {
  try {
    const url = new URL(target);
    if (url.origin !== localOrigin || url.username || url.password) return false;
    const hit = lookup(url.pathname);
    return !!hit?.source.manifests.has(hit.filename);
  } catch (e) { return false; }
}

async function serve(req, res, pathname, cors) {
  const hit = lookup(pathname);
  if (!hit) { res.writeHead(404, cors); return res.end(); }
  const { source, filename } = hit;
  if (!source.manifests.has(filename) && source.lazy.has(filename)) {
    const load = source.lazy.get(filename);
    const pending = typeof load === 'function' ? load() : load;
    source.lazy.set(filename, pending);
    try { await pending; source.lazy.delete(filename); }
    catch (error) {
      if (source.lazy.get(filename) === pending && typeof load === 'function') source.lazy.set(filename, load);
      if (!res.destroyed) { res.writeHead(502, cors); res.end(); }
      return;
    }
  }
  if (source.manifests.has(filename)) {
    res.writeHead(200, { ...cors, 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' });
    return res.end(source.manifests.get(filename));
  }
  const url = source.files.get(filename);
  if (!url) { res.writeHead(404, cors); return res.end(); }
  let body;
  try {
    const range = /^bytes=\d+-\d*$/.test(req.headers.range || '') ? req.headers.range : null;
    ({ res: body } = await open(url, source, Date.now() + 30000, range));
    if (res.destroyed) return body.destroy();
    const headers = { ...cors, 'content-type': filename.endsWith('.ts') ? 'video/mp2t' : 'video/mp4' };
    for (const name of ['content-length', 'content-range', 'accept-ranges']) {
      if (body.headers[name]) headers[name] = body.headers[name];
    }
    res.writeHead(body.statusCode, headers);
    await pipeline(body, res);
  } catch (e) {
    if (!res.headersSent && !res.destroyed) { res.writeHead(502, cors); res.end(); }
    else if (!res.destroyed) res.destroy();
  }
}

module.exports = { PREFIX, UnsupportedPlaylist, prepare, isLocalManifest, serve };
