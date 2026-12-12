'use strict';
/*
 * core/remux.js — hand a torrent copy to a browser without touching its pixels.
 *
 * Two players live in this product and they want different containers.
 *
 * The TV app plays Matroska natively (media3): it keeps the file exactly as it is, which is what makes
 * x264 10-bit and an E-AC3/DTS bitstream reach the receiver intact. It sends `container:"any"` and this
 * module stays out of its way.
 *
 * A browser has no native Matroska playback, so for `container:"mp4"` the hub re-wraps the same packets
 * into fragmented MP4 on the fly and pipes them out: `-c:v copy` always (this box has an i5-8500T and no
 * GPU; decoding 1080p24 x264 in software is how a remux becomes a slideshow), and `-c:a copy` when the
 * audio codec is legal in MP4, transcoded to AAC only when it is not (AC-3, DTS, TrueHD). Nothing here
 * re-encodes video. Ever.
 *
 * Fragmented MP4, not plain MP4: a normal MP4 starts with a `moov` atom that cannot be written until the
 * end of the file, so a stream that never ends has no header and plays nothing. `frag_keyframe +
 * empty_moov + default_base_moof` puts an empty `moov` first and appends `moof`/`mdat` pairs at keyframe
 * boundaries, which is the only MP4 shape that can be produced while it is being read. (Worth knowing:
 * the flag is spelled `empty_moov`, not `empty_moof`; this build rejects the latter, and the whole first
 * draft of this file produced a 200 whose body ffprobe could not identify.)
 *
 * Verified on this box with its own ffmpeg 7.0.2 against a live engine stream, then ffprobed the bytes:
 *   -i <engine>/play/<hash>/1 -map 0 -c:v copy -c:a copy -movflags frag_keyframe+empty_moov+default_base_moof
 *     -f mp4 pipe:1 | head -c 2000000   -> 2000000 bytes in 151 ms, ffprobe: mov,mp4 + h264 + aac
 *   -ss 600 -i … -c:a aac -b:a 192k     -> valid MP4, first byte 82 ms after start
 * That is the acceptance test, not "the process exited 0".
 *
 * Track selection is real: `?a=a:1` maps that container stream and nothing else, so choosing the Hindi
 * dub in a browser is a byte-level fact rather than a wish. `?s=s:2` burns a text subtitle in as mov_text
 * (MP4 has no other subtitle codec a browser will read).
 *
 * The child dies with the connection. `res.on('close')` is the only reliable end signal a streaming
 * browser gives, and an ffmpeg nobody is reading would otherwise sit on the engine's cache and on CPU.
 *
 * `container:"hls"` is the optional third answer: the same copy, cut into fMP4 HLS segments in a rolling
 * window under data/hls. It exists for players that want a playlist rather than one long response; the
 * mp4 path is the one the web client uses.
 *
 * No npm: child_process + http.
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// The hub's read-ahead cushion. A remux reads the same torrent bytes through this hub's own proxy, so one
// sequential read of a swarm feeds every screen at once instead of ffmpeg opening a competing read.
const readahead = require('./readahead');
const gateway = require('./gateway');
const hlsSource = require('./hls-source');
// The addons public-address transport. An ffmpeg input URL is an arbitrary socket dial executed by
// another process, so before any URL reaches spawnFfmpeg it is proved to be public (resolved and
// pinned the same way the addon fetches are) or to be this hub's own engine.
const transport = require('./addons').util;

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');

const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
const AUDIO_KBPS = process.env.REMUX_AUDIO_KBPS || '192k';
// One ffmpeg per viewer is the point; past this a new request is refused fast rather than queueing
// behind a stream that may run for two hours.
const MAX_CHILDREN = Math.max(1, Number(process.env.REMUX_MAX_CHILDREN || 3));
// No output bytes for this long means the engine stopped feeding us (or the swarm died).
const STALL_MS = Number(process.env.REMUX_STALL_MS || 45000);
// How long to wait for ffmpeg's FIRST output byte before calling the engine cold. Longer than a normal
// start (a warm copy hands over its first fragment in well under a second) and shorter than a browser will
// sit there: a Matroska remux has to read the head and the tail of the file before it can write anything,
// and on a copy the engine has not cached, that is a swarm download, not a disk read.
const FIRST_BYTE_MS = Number(process.env.REMUX_FIRST_BYTE_MS || 25000);
const HLS_DIR = process.env.REMUX_HLS_DIR || path.join(DATA_DIR, 'hls');
const HLS_SEGMENT_SEC = Math.max(2, Number(process.env.REMUX_HLS_TIME || 4));
const HLS_WINDOW = Math.max(6, Number(process.env.REMUX_HLS_WINDOW || 20));
const HLS_IDLE_MS = Number(process.env.REMUX_HLS_IDLE_MS || 90000);

/** Codecs an MP4 container may carry that a browser will also decode without complaint. */
const MP4_AUDIO = new Set(['aac', 'mp3']);
const LOCAL_VIDEO_FORMATS = new Map([
  ['.mp4', 'mov'], ['.m4v', 'mov'], ['.mov', 'mov'],
  ['.mkv', 'matroska'], ['.webm', 'matroska'],
  ['.ts', 'mpegts'], ['.m2ts', 'mpegts'], ['.avi', 'avi'], ['.wmv', 'asf'],
]);
const PROGRESSIVE_FORMATS = 'mov,matroska,webm,mpegts,mpeg,avi,asf,mp3,aac,flac,ogg,wav,ac3,eac3';
function localVideoFormat(real) { return LOCAL_VIDEO_FORMATS.get(path.extname(real).toLowerCase()); }
/** Text subtitles we can convert; bitmap tracks (PGS/VobSub/DVB) cannot become WebVTT or mov_text. */
const TEXT_SUBS = { subrip: 'srt', srt: 'srt', ass: 'ass', ssa: 'ass', webvtt: 'vtt', mov_text: 'vtt', text: 'vtt' };

const children = new Map(); // id -> { child, url, hash, started, bytes, lastByte, note, mode }
const hlsJobs = new Map();  // id -> { params, child, lastSeen, dir, started }
const subCache = new Map(); // key -> { at, body }
let binSeen = { found: null, version: null, note: 'not checked', at: 0 };
let rejected = 0;

/** Headers for ffmpeg's HTTP input, and for the `h`/`ah` parameters on a remux URL. */
function headerLine(headers) {
  return Object.entries(headers || {}).map(([k, v]) => k + ': ' + String(v)).join('\r\n');
}
function headersFromParam(raw) {
  const out = {};
  for (const part of String(raw || '').split('||')) {
    const at = part.indexOf(':');
    if (at > 0) out[part.slice(0, at)] = part.slice(at + 1);
  }
  return out;
}

function checkBin() {
  let r;
  try {
    r = spawnSync(FFMPEG_BIN, ['-version'], { timeout: 4000, encoding: 'utf8' });
  } catch (e) {
    binSeen = { found: false, version: null, note: e.message, at: Date.now() };
    return binSeen;
  }
  if (!r || r.error || r.status !== 0) {
    binSeen = {
      found: false, version: null, at: Date.now(),
      note: r && r.error && r.error.code === 'ENOENT'
        ? FFMPEG_BIN + ' not found on PATH (set FFMPEG_BIN)' : 'ffmpeg -version failed',
    };
    return binSeen;
  }
  binSeen = {
    found: true, version: String(r.stdout || '').split('\n')[0].replace(/^ffmpeg version /, '').slice(0, 40),
    note: '', at: Date.now(),
  };
  return binSeen;
}

const stamp = () => new Date().toISOString();
const log = (...a) => console.log(stamp(), ...a);

function sendJson(res, cors, code, body, extraHeaders) {
  if (res.writableEnded) return;
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }, cors || {}, extraHeaders || {}));
  res.end(JSON.stringify(body));
}

/** `/play/<hash>/<fileId>` back into the two things that name a copy. */
function parseEngineUrl(u) {
  let m;
  try { m = ENGINE_PATH_RE.exec(new URL(String(u)).pathname); } catch (e) { /* not a URL */ }
  if (!m || m[2] === undefined) return { hash: null, fileId: null };
  return { hash: m[1].toLowerCase(), fileId: Number(m[2]) };
}

// Which http(s) URLs this hub's OWN engine may answer — the same rule /app/v1/proxy applies (index.js):
// the engine's stream path in either dialect, on a loopback host or the configured TORR_URL origin.
// Everything else must be public. An engine URL minted by the built-in engine is recognised live, so an
// engine adopted onto a fresh ephemeral port after boot still passes.
const TORR_ENGINE_ORIGIN = (() => {
  try { return new URL(String(process.env.TORR_URL || 'http://127.0.0.1:8090').replace(/\/+$/, '')).origin; }
  catch (e) { return null; }
})();
const ENGINE_PATH_RE = /^\/(?:play|api\/stream)\/([0-9a-fA-F]{40})(?:\/(\d+))?$/;
function isEngineTarget(target) {
  try {
    const parsed = new URL(String(target));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!ENGINE_PATH_RE.test(parsed.pathname)) return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host) || host === '0.0.0.0') return true;
    if (TORR_ENGINE_ORIGIN && parsed.origin === TORR_ENGINE_ORIGIN) return true;
    return false;
  } catch (e) {
    return false;
  }
}

/**
 * Prove every ffmpeg input URL is either the hub's engine or a public host, before a socket is opened
 * anywhere — the audio donor (`au`) included. Resolves when all inputs are allowed; rejects with the
 * transport's ADDON_URL_BLOCKED error when one is not. The check runs once per request, before the
 * first spawn; the retry walk replans codecs, not URLs.
 */
async function checkRemuxInputs(targets) {
  const checks = [];
  for (const t of targets) {
    if (!t || !/^https?:\/\//i.test(t) || isEngineTarget(t)) continue;
    checks.push(transport.resolvePublicAddresses(t, 8000).catch((e) => { throw e; }));
  }
  await Promise.all(checks);
}

function addHttpInput(args, target, headers, streamOpening = false) {
  let engineProxy = null;
  if (isEngineTarget(target)) {
    const url = new URL(target);
    let activeOrigin = null;
    try { activeOrigin = new URL(gateway.enginePlayUrl('0'.repeat(40), 0)).origin; } catch (e) { /* engine unconfigured */ }
    if (!url.username && !url.password && (url.origin === activeOrigin || url.origin === TORR_ENGINE_ORIGIN)) {
      engineProxy = readahead.wrapInput(target, 0, { forceProxy: true });
    }
  }
  if (engineProxy) {
    const input = new URL(engineProxy);
    const protocols = input.protocol === 'https:' ? 'https,tls,tcp' : 'http,tcp';
    if (headers && Object.keys(headers).length) {
      input.searchParams.set('h', Object.entries(headers).map(([name, value]) => name + ':' + value).join('||'));
    }
    // Only the Hub's byte proxy gets TCP/TLS. A network playlist or concatenation manifest embedded
    // in the source must not turn the child into a second network client.
    if (streamOpening) args.push('-seekable', '0');
    args.push('-protocol_whitelist', protocols, '-format_whitelist', PROGRESSIVE_FORMATS, '-i', input.href);
    return;
  }
  if (headers && Object.keys(headers).length) args.push('-headers', headerLine(headers));
  // ffmpeg names the handshake under an https URL a separate `tls` protocol, and a manifest can pull
  // its segments through `crypto`. A whitelist of only http,https therefore refused every https input
  // outright — live channels died here with "Protocol 'tls' not on whitelist" before one byte moved.
  // The engine-proxy branch above already ships https,tls,tcp; this borrows that set plus crypto for
  // encrypted playlists. A plain http target keeps http,tcp, which covers the old behaviour.
  const proto = /^https:/i.test(String(target)) ? 'https,tls,crypto,tcp' : 'http,tcp';
  args.push('-protocol_whitelist', proto, '-i', target);
}

/** `a:1`, `1`, or a media.js track id -> the container stream index, or null. */
function streamIndex(ref, kind) {
  const s = String(ref == null ? '' : ref).trim().toLowerCase();
  if (!s) return null;
  const m = new RegExp('^' + kind + ':?(\\d+)$').exec(s);
  const n = m ? Number(m[1]) : Number(s);
  return Number.isInteger(n) && n >= 0 && n < 64 ? n : null;
}

/**
 * Which audio handling to try, in order. When core/media.js already read this copy we know its codec and
 * get it right first time; when we do not know, copy first (never worse for quality) and fall back.
 */
function audioPlans(tracks, audioIdx) {
  if (!tracks) return ['copy', 'aac', 'none'];
  const list = tracks.audioTracks || [];
  if (!list.length) return ['none'];
  const pick = (audioIdx != null && list.find((t) => t.id === 'a:' + audioIdx))
    || list.find((t) => t.default) || list[0];
  return MP4_AUDIO.has(String(pick.codec || '').toLowerCase()) ? ['copy'] : ['aac'];
}

/** The single answer for "how must this copy's audio enter MP4": 'copy', 'aac' or 'none'. */
function planFor(tracks, audioIdx) {
  const plans = audioPlans(tracks, audioIdx);
  return plans[0];
}

/** The ffmpeg argument list: one shared builder so the mp4 and hls paths cannot drift apart. */
function baseArgs(p, plan, format) {
  const args = ['-hide_banner', '-loglevel', 'error'];
  const startMs = Math.max(0, Number(p.startMs) || 0);
  if (startMs > 0) args.push('-ss', (startMs / 1000).toFixed(3));
  // The cushion sits in front of ffmpeg too: the bytes this hub already pulled for the Play press and for
  // the first frame are the bytes ffmpeg reads next, and a swarm gets one sequential reader instead of two
  // competing ones pushing each other's cache out. Off, or for a non-torrent input, this is what it was.
  if (p.hlsInput) {
    const protocols = p.url.startsWith('https:') ? 'https,tls,tcp' : 'http,tcp';
    args.push('-protocol_whitelist', protocols, '-format_whitelist', 'hls,mpegts,mov',
      '-allowed_extensions', 'm3u8,ts,mp4,m4s', '-f', 'hls', '-i', p.url);
  } else if (p.localFormat) {
    // Both the file path and its container are verified before spawn. A playlist or an auto-detected
    // demuxer must never turn a library file into a request for another file.
    args.push('-protocol_whitelist', 'file', '-format_whitelist', p.localFormat, '-f', p.localFormat, '-i', p.url);
  } else {
    addHttpInput(args, p.url, p.headers, p.streamOpening);
  }
  if (p.audioUrl) {
    // A second input is the donor copy for a language the picture itself does not carry. The same time
    // offset is applied to both inputs, so a seek lands the picture and the donor audio on the same cut.
    if (startMs > 0) args.push('-ss', (startMs / 1000).toFixed(3));
    addHttpInput(args, p.audioUrl, p.audioHeaders);
  }
  // One picture stream: `0:v` maps *every* video track (cover art, a second angle), and a file with
  // two made the mixed MP4 expose an HEVC cover before the film on a panel that could not decode it.
  args.push('-map', '0:v:0');
  if (plan !== 'none') {
    // The track ids the hub publishes are ffprobe's *global* stream indexes (`a:3` on a file whose
    // third stream is audio), so a donor is mapped as `1:3`, not `1:a:3` — the latter means "the
    // fourth audio stream" and matched no streams on a real Hindi donor, failing every mix. An
    // unmeasured donor falls back to its first audio stream, never to stream 0 (which is the video
    // on a video copy used as an audio donor).
    args.push('-map', p.audioUrl
      ? (p.audioOrd == null ? '1:a:0' : '1:' + p.audioOrd)
      : (p.audioIdx != null ? '0:' + p.audioIdx : '0:a:0?'));
  }
  if (p.subIdx != null) args.push('-map', '0:' + p.subIdx);
  // HEVC→H.264 transcoding: when this screen cannot decode the copy's video codec, re-encode it instead
  // of refusing. `-c:v libx264 -crf 20 -preset fast` keeps the first frame under ~2 s on a cold copy
  // while every container keeps its own audio/subtitle rules. A screen that *can* decode the codec
  // still gets `-c:v copy` — no re-encode, no quality loss.
  const videoCodec = p.transcode
    ? ['-c:v', 'libx264', '-crf', '20', '-preset', 'fast', '-pix_fmt', 'yuv420p',
      '-force_key_frames', 'expr:gte(t,n_forced*2)']
    : ['-c:v', 'copy'];
  if (format === 'mp4') {
    const durMs = Math.max(0, Number(p.durMs) || 0);
    if (durMs > 0) args.push('-t', (durMs / 1000).toFixed(3));
    args.push(...videoCodec);
    if (plan === 'copy') {
      args.push('-c:a', 'copy');
      // MPEG-TS deliveries (live channels, any m3u8 source) carry AAC in ADTS framing, and the MP4
      // muxer refuses ADTS outright ("Malformed AAC bitstream"). This filter rewrites each packet's
      // header to ASC. It rejects every codec but aac, so it rides only playlist inputs; engine and
      // library copies keep their old argument list, byte for byte.
      if (!p.hlsInput && !p.localFormat && /\.m3u8([?#]|$)/i.test(String(p.url))) args.push('-bsf:a', 'aac_adtstoasc');
    } else if (plan === 'aac') args.push('-c:a', 'aac', '-b:a', AUDIO_KBPS);
    else args.push('-an');
    if (p.subIdx != null) args.push('-c:s', 'mov_text');
    args.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1');
  } else {
    args.push(...videoCodec);
    if (plan === 'copy') {
      args.push('-c:a', 'copy');
      // Same ADTS-to-ASC rewrite for the HLS output path: its fmp4 segments go through the same muxer.
      if (!p.hlsInput && !p.localFormat && /\.m3u8([?#]|$)/i.test(String(p.url))) args.push('-bsf:a', 'aac_adtstoasc');
    } else if (plan === 'aac') args.push('-c:a', 'aac', '-b:a', AUDIO_KBPS);
    else args.push('-an');
    if (p.subIdx != null) args.push('-c:s', 'mov_text');
    args.push(
      '-f', 'hls',
      '-hls_time', String(HLS_SEGMENT_SEC),
      '-hls_list_size', String(HLS_WINDOW),
      '-hls_segment_type', 'fmp4',
      '-hls_flags', 'delete_segments+independent_segments+omit_endlist+temp_file',
      '-hls_segment_filename', path.join(p.dir, 'seg%05d.m4s'),
      path.join(p.dir, 'index.m3u8'),
    );
  }
  return args;
}

function spawnFfmpeg(args, id) {
  const child = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (c) => {
    err += c;
    if (err.length > 4000) err = err.slice(0, 4000);
  });
  child.on('error', (e) => {
    log('REMUX FAIL', 'id=' + id, 'cause=spawn', e.code === 'ENOENT' ? FFMPEG_BIN + ' not found' : e.message);
  });
  child._stderr = () => err.replace(/\s+/g, ' ').slice(0, 200);
  return child;
}

function killChild(child, why) {
  if (!child || child.exitCode !== null || child.killed) return;
  try { child.kill('SIGTERM'); } catch (e) { /* gone */ }
  const t = setTimeout(() => {
    try { if (child.exitCode === null) child.kill('SIGKILL'); } catch (e) { /* gone */ }
  }, 500);
  if (t.unref) t.unref();
  child._killedBy = why;
}

// ---- fMP4 over one HTTP response -------------------------------------------------------------------

/**
 * GET /app/v1/remux?u=<engine play url>&v=mp4[&a=a:1][&s=s:2][&start=<ms>][&dur=<ms>]
 * Answers a fragmented MP4 stream built from the copy's own packets. `u` is validated: this endpoint is
 * for the engine's stream, not a general-purpose proxy (that job is /app/v1/proxy).
 */
/** One byte range — the only kind a media client sends. `to` may be open-ended. */
function parseRange(header) {
  const m = /^bytes=(\d+)-(\d*)$/i.exec(String(header || '').trim());
  if (!m) return null;
  const from = Number(m[1]);
  const to = m[2] === '' ? null : Number(m[2]);
  if (!Number.isFinite(from) || (to != null && to < from)) return null;
  return { from, to, limit: to == null ? 0 : to - from + 1 };
}

const invalidOpenings = new Map();
const INVALID_OPENING_MS = 90 * 1000;
const invalidEngineHeader = /invalid as first byte of an EBML|EBML header parsing failed|invalid data found when processing input/i;

function engineFileKey(hash, fileId) {
  return gateway.engineGeneration() + ':' + hash + ':' + fileId;
}

function openingFailed(who) {
  const key = engineFileKey(who.hash, who.fileId);
  const until = invalidOpenings.get(key);
  if (until > Date.now()) return true;
  invalidOpenings.delete(key);
  // A sparse hole starts with zeros, never the EBML header of a Matroska or WebM file.
  if (!/\.(mkv|webm)$/i.test(String(who.fileName || ''))) return false;
  const prefix = readahead.get(who)?.find(0)?.buf;
  return !!prefix && prefix.length >= 4 && prefix.readUInt32BE(0) === 0;
}

function rememberOpeningFailure(key) {
  invalidOpenings.delete(key);
  invalidOpenings.set(key, Date.now() + INVALID_OPENING_MS);
  if (invalidOpenings.size > 256) invalidOpenings.delete(invalidOpenings.keys().next().value);
}

async function serve(req, res, u, cors, tracksLookup, resolveLocalMedia, localOrigin) {
  const target = u.searchParams.get('u') || '';
  const hlsInput = localOrigin && hlsSource.isLocalManifest(target, localOrigin);
  const kind = String(u.searchParams.get('v') || 'mp4').toLowerCase();
  const local = /^file:\/\//i.test(target);
  if (!/^https?:\/\//i.test(target) && !(local && resolveLocalMedia)) {
    rejected++;
    return sendJson(res, cors, 400, { error: 'remux needs an absolute http url in u' });
  }
  let localInput = null;
  let localFormat = null;
  if (local) {
    const { real, status, error } = await resolveLocalMedia(target);
    localFormat = real && localVideoFormat(real);
    if (error || !localFormat) {
      rejected++;
      return sendJson(res, cors, status || 415, { error: error || 'unsupported local video container' });
    }
    localInput = real;
  }
  if (kind !== 'mp4') {
    rejected++;
    return sendJson(res, cors, 400, { error: 'remux serves mp4; ask for container hls for a playlist' });
  }
  const who = parseEngineUrl(target);
  const audioIdx = streamIndex(u.searchParams.get('a'), 'a');
  const subIdx = streamIndex(u.searchParams.get('s'), 's');
  const audioUrl = String(u.searchParams.get('au') || '');
  if (audioUrl && !/^https?:\/\//i.test(audioUrl)) {
    rejected++;
    return sendJson(res, cors, 400, { error: 'remux audio donor needs an absolute http url in au' });
  }
  // The inputs are about to be dialled by a child process, not by this one — no transport wall of ours
  // sits between ffmpeg and the address unless we prove it here. Engine URLs this hub minted pass;
  // anything else must resolve public before the first spawn. (The caller gets the same answer shape
  // /app/v1/proxy gives for a refused pass-through.)
  try {
    await checkRemuxInputs([hlsInput ? null : target, audioUrl]);
  } catch (e) {
    rejected++;
    return sendJson(res, cors, 403, { error: 'remux target refused', detail: 'address is not a public endpoint' });
  }
  // An absent `ao` is not index 0: it means the hub did not measure the donor, and 0 on a video copy
  // is its picture. Keep it absent so baseArgs maps the donor's first *audio* stream.
  const aoParam = u.searchParams.get('ao');
  const audioOrd = audioUrl ? (aoParam == null ? null : (streamIndex(aoParam, 'a') ?? 0)) : null;
  const requestedPlan = String(u.searchParams.get('ap') || '').toLowerCase();
  const audioPlan = ['copy', 'aac', 'none'].includes(requestedPlan)
    ? requestedPlan
    : (audioUrl ? 'aac' : '');
  const transcode = String(u.searchParams.get('tc') || '0') === '1';
  const headers = headersFromParam(u.searchParams.get('h'));
  const audioHeaders = headersFromParam(u.searchParams.get('ah'));
  const startMs = Math.max(0, Number(u.searchParams.get('start')) || 0);
  const durMs = Math.max(0, Number(u.searchParams.get('dur')) || 0);
  const sizeHint = Math.max(0, Number(u.searchParams.get('size')) || 0);
  const tracks = who.hash && tracksLookup ? tracksLookup(who.hash, who.fileId) : null;
  // The donor's audio is not in the picture's container, so the primary track list cannot decide how it
  // enters MP4. The play path already chose `ap` from the donor's own codec; the fallback walk changes a
  // failed `copy` to `aac` and leaves `none` alone.
  const plans = audioUrl
    ? (audioPlan === 'copy' ? ['copy', 'aac'] : [audioPlan || 'aac'])
    : audioPlan ? [audioPlan] : audioPlans(tracks, audioIdx);
  if (subIdx != null) {
    const t = tracks && (tracks.subtitleTracks || []).find((x) => x.id === 's:' + subIdx);
    if (tracks && !t) {
      // We know this file and it has no such track: refuse instead of asking ffmpeg to fail.
      rejected++;
      return sendJson(res, cors, 400, { error: 'this copy has no subtitle track ' + subIdx });
    }
  }
  if (children.size >= MAX_CHILDREN) {
    rejected++;
    return sendJson(res, cors, 503, {
      error: 'remux busy', retryAfterMs: 3000, active: children.size, max: MAX_CHILDREN,
    }, { 'Retry-After': '3' });
  }
  // A browser — and `curl -r` — asks for a byte range. A remux is generated as it runs, so the total
  // length is not knowable and the range can only be honoured from the front: a 206 whose Content-Range
  // names the exact bytes it will send (total `*` when the total is unknowable), or a plain 200 when the
  // client only asked for everything from byte 0 onwards - which is what a browser's media element does. Ignoring the header, which is
  // what this did first, means `curl -r 0-2000000` on a 2 GB film downloaded all 2 GB and the check that
  // was supposed to prove the container worked never finished. A range starting past byte 0 can only be
  // served by asking ffmpeg to start at a *time*, which is a guess about where the bytes are: the guess is
  // made only when this file's own size and duration are known, and it is reported in the response.
  const range = parseRange(req.headers.range);
  const engine = gateway.enginePlayUrl(who.hash, who.fileId);
  const fromCurrentEngine = who.hash && isEngineTarget(target) && engine
    && new URL(target).origin === new URL(engine).origin;
  const openingKey = fromCurrentEngine && !startMs && (!range || range.from === 0) && !audioUrl
    ? engineFileKey(who.hash, who.fileId) : null;
  let seekMs = startMs;
  let seekApprox = false;
  if (range && range.from > 0) {
    const totalBytes = (tracks && tracks.sizeBytes) || sizeHint;
    const totalMs = (tracks && tracks.durationMs) || durMs;
    const est = totalBytes > 0 && totalMs > 0
      ? Math.round((range.from / totalBytes) * totalMs) : 0;
    if (est > 0) {
      seekMs = startMs + est;
      seekApprox = true;
    }
  }
  // Matroska frames can be decoded from the head. A first byte request need not wait on a
  // torrent's seek index at the tail. Later position and byte-range seeks still use the index.
  const streamOpening = fromCurrentEngine && transcode && !seekMs && (!range || range.from === 0)
    && u.searchParams.get('linear') === '1';
  const p = { url: localInput || target, localFormat, hlsInput, audioIdx, subIdx, startMs: seekMs, durMs,
    audioUrl, audioOrd, audioPlan, headers, audioHeaders, transcode, streamOpening };
  const id = crypto.randomBytes(5).toString('hex');
  const t0 = Date.now();
  let attempt = 0;
  let gen = 0; // which attempt owns this response right now
  let settled = false;
  let bytes = 0;
  let child = null;

  const finish = (cause, detail) => {
    if (settled) return;
    settled = true;
    if (openingKey && cause === 'failed' && bytes === 0 && invalidEngineHeader.test(detail || '')) {
      rememberOpeningFailure(openingKey);
    }
    if (openingKey && bytes > 0) invalidOpenings.delete(openingKey);
    if (child) children.delete(id);
    log('REMUX END', 'id=' + id, 'phase=body', 'cause=' + cause, 'elapsed=' + (Date.now() - t0) + 'ms',
      'bytes=' + bytes, 'hash=' + (who.hash || '-').slice(0, 12), 'audio=' + (p.audioIdx == null ? 'first' : p.audioIdx),
      detail ? 'detail=' + detail : '');
  };

  // A stalled pipe is a dead swarm, and the viewer deserves to find out before their buffer runs dry.
  //
  // Two different silences, because they mean different things. Nothing at all out of ffmpeg means the
  // engine has not served this file yet — a Matroska reader wants the head AND the tail of the file (the
  // seek index), so a cold 2 GB copy inside a season pack can sit for minutes doing exactly that, and the
  // browser is still waiting for its first byte. Bytes that started and then stopped means the swarm died
  // mid-film. Both get a watchdog, and each attempt gets its own: an interval armed once for the whole
  // request is cleared by the first retry and never re-armed, and that is how a remux child here ran for
  // ten minutes producing nothing while the module reported a 45 s stall limit.
  let watch = null;
  let lastByte = Date.now();
  const armWatch = (plan) => {
    if (watch) clearInterval(watch);
    const started = Date.now();
    let out = 0;
    watch = setInterval(() => {
      if (settled) { clearInterval(watch); return; }
      const quiet = Date.now() - lastByte;
      if (out === 0 && quiet >= FIRST_BYTE_MS) {
        clearInterval(watch);
        killChild(child, 'no-first-byte');
        tryNext('the engine served nothing to ffmpeg in ' + FIRST_BYTE_MS + 'ms (' + plan + ')');
      } else if (out > 0 && quiet >= STALL_MS) {
        clearInterval(watch);
        killChild(child, 'stall');
        if (bytes === 0) tryNext('no bytes after ' + STALL_MS + 'ms from the engine');
        else finish('stall');
      }
      out = bytes;
    }, 5000);
    if (watch.unref) watch.unref();
    return started;
  };

  let starved = ''; // set once any attempt proves the engine had no bytes for us yet

  // The answer when nothing more can be tried: either the engine never got the file, which is a cold
  // torrent and the client knows to wait, or this pipeline genuinely cannot cut the file, which is ours
  // to report. Split out because two different paths now reach it.
  const giveUp = (why) => {
    if (watch) clearInterval(watch);
    if (!res.writableEnded && !res.headersSent) {
      // The engine not answering for the file is not the same failure as ffmpeg refusing a codec: it is
      // the cold-torrent case, and the client already knows what to do with a warming answer.
      const cold = who.hash && /served nothing|from the engine/.test(why);
      rejected++;
      sendJson(res, cors, cold ? 503 : 502, cold
        ? { error: 'warming', warming: true, detail: why, retryAfterMs: 5000, hash: who.hash, fileId: who.fileId }
        : { error: 'remux failed', detail: why, hash: who.hash, fileId: who.fileId },
        cold ? { 'Retry-After': '5' } : null);
    } else if (!res.writableEnded) res.end();
    finish('failed', why);
  };

  const tryNext = (why) => {
    if (settled) return;
    // Remember an engine that has not answered yet. The next plan may fail through a different
    // handler whose message says only "ffmpeg exited 0", and losing this fact at that point is what turns
    // a cold torrent into a hard failure the viewer is told about.
    if (/served nothing|from the engine/.test(why)) starved = why;
    // An engine that has not served a single byte will not serve one because we asked for a different
    // audio codec. Walking the remaining plans costs a full first-byte wait each time and lands on the
    // same answer: measured this month a cold copy held a browser's player silent for 75 seconds across
    // three plans before saying anything at all. So when the silence belongs to the swarm, stop paying
    // for it and say what is true once - before claiming a retry that never happens.
    if (starved && bytes === 0 && !res.headersSent) { giveUp(starved); return; }
    if (attempt > 0) log('REMUX RETRY', 'id=' + id, 'from=' + plans[attempt - 1], 'to=' + plans[attempt], 'because=' + why);
    if (attempt >= plans.length) { giveUp(why || starved); return; }
    const plan = plans[attempt];
    const args = baseArgs(p, plan, 'mp4');
    child = spawnFfmpeg(args, id);
    const mine = child; // the outer `child` moves on when we retry; these handlers must not follow it
    const my = ++gen;
    children.set(id, { child, url: target, hash: who.hash, started: t0, mode: 'mp4', plan, note: plan });
    attempt++;
    armWatch(plan);

    const first = (chunk) => {
      mine.stdout.removeListener('data', first);
      // A killed child still has buffered bytes, and they arrive after the next attempt is already running -
      // which is how a remux here wrote its status line twice and took the whole hub down with
      // ERR_HTTP_HEADERS_SENT. Whoever is speaking, only the current attempt may answer the client.
      if (my !== gen || settled || res.headersSent || res.writableEnded) return;
      const head = {
        'Content-Type': 'video/mp4',
        'Cache-Control': 'no-store',
        'X-Remux': 'fmp4 audio=' + plan + ' video=' + (p.transcode ? 'libx264' : 'copy') + (p.audioUrl ? ' mix=1' : ''),
      };
      // Only a bounded range is a genuine partial response. An open-ended one - `Range: bytes=0-`, the probe
      // every browser sends first - gets the whole stream under a plain 200, because a 206 has to name the
      // last byte it will send and a stream with no end has none. The form used here before (`bytes 0-*`, a
      // star standing where the last byte belongs) is not valid HTTP, and Chrome answered it by giving up on
      // the source entirely: the identical bytes, answered 200, decode and advance normally.
      const bounded = !!range && range.limit > 0;
      if (bounded) {
        head['Content-Range'] = 'bytes ' + range.from + '-' + (range.from + range.limit - 1) + '/'
          + (tracks && tracks.sizeBytes ? tracks.sizeBytes : '*');
      }
      if (seekApprox) head['X-Remux-Seek'] = 'approximate:' + seekMs + 'ms';
      res.writeHead(bounded ? 206 : 200, Object.assign(head, cors));
      const limit = bounded ? range.limit : 0; // 0 means the client set no upper bound
      let served = 0;
      const pump = (c) => {
        if (my !== gen || res.writableEnded || settled) return;
        if (limit && served + c.length > limit) {
          res.write(c.slice(0, limit - served));
          served = limit;
          clearInterval(watch);
          killChild(child, 'range-end'); // the film is not over; this request is
          if (!res.writableEnded) res.end();
          finish('range-end');
          return;
        }
        served += c.length;
        // Backpressure, not a queue: a TV reading slower than ffmpeg remuxes must pause the faucet,
        // or every unread chunk of a two-hour film piles into Node's write buffer and the hub's RSS
        // grows without bound — and the stall watchdog then reads CLIENT slowness as SWARM slowness.
        if (!res.write(c)) {
          try { child.stdout.pause(); } catch (e) { /* gone */ }
          res.once('drain', () => {
            if (my === gen && !settled && !res.writableEnded) {
              try { child.stdout.resume(); } catch (e) { /* gone */ }
            }
          });
        }
      };
      pump(chunk);
      child.stdout.on('data', pump);
      mine.stdout.on('end', () => {
        if (my !== gen) return;
        clearInterval(watch);
        if (!res.writableEnded) res.end();
      });
    };
    mine.stdout.on('data', (c) => {
      if (my !== gen) return; // bytes from an attempt we abandoned must not feed this one's watchdog
      bytes += c.length;
      lastByte = Date.now();
    });
    mine.stdout.on('data', first); // first chunk decides the status line; pipe handles the rest
    mine.on('close', (code) => {
      if (my !== gen || settled) return;
      if (bytes === 0) {
        // Nothing came out: a wrong map or a codec the container rejects. Try the next plan honestly.
        const why = (child._stderr() || 'ffmpeg exited ' + code);
        if (/matches no streams|Invalid argument|Codec|does not contain|-c:a/.test(why) && attempt < plans.length) {
          tryNext(why);
        } else {
          clearInterval(watch);
          rejected++;
          // Same judgement as the last-resort branch of tryNext, reached from the other direction: this
          // child produced nothing, and either we already know the engine is still fetching the piece or
          // ffmpeg exited cleanly with an empty pipe, which is what reading a cold engine looks like.
          const quiet = !String(child._stderr() || '').trim() && code === 0;
          const cold = !!who.hash && (starved || quiet);
          const detail = starved || why;
          if (!res.headersSent) {
            sendJson(res, cors, cold ? 503 : 502, cold
              ? { error: 'warming', warming: true, detail, retryAfterMs: 5000, hash: who.hash, fileId: who.fileId }
              : { error: 'remux failed', detail: why, hash: who.hash, fileId: who.fileId },
              cold ? { 'Retry-After': '5' } : null);
          } else if (!res.writableEnded) res.end();
          finish('failed', detail);
        }
        return;
      }
      clearInterval(watch);
      if (code !== 0 && child._killedBy !== 'client-disconnect') finish('ffmpeg-exit-' + code, child._stderr());
      else finish(child._killedBy || 'complete');
    });
  };

  res.on('close', () => {
    clearInterval(watch);
    if (child) killChild(child, 'client-disconnect');
    if (bytes === 0 && !res.headersSent) rejected++;
    finish(child && child._killedBy ? child._killedBy : 'client-disconnect');
  });
  log('REMUX START', 'id=' + id, 'container=mp4', 'hash=' + (who.hash || '-').slice(0, 12),
    'file=' + who.fileId, 'audio=' + (p.audioIdx == null ? 'first' : p.audioIdx),
    p.audioUrl ? 'mix=1 auOrd=' + p.audioOrd + ' ap=' + p.audioPlan : 'mix=0',
    'sub=' + (p.subIdx == null ? 'none' : p.subIdx), 'start=' + startMs + 'ms',
    range ? 'range=' + range.from + '-' + (range.to == null ? '' : range.to) : 'range=none',
    seekApprox ? 'seek=approximate-' + seekMs + 'ms' : '',
    'plans=' + plans.join('/'));
  tryNext(null);
}

/** Relative URL for a remux response. Kept relative so no host is baked into a PlayTarget. */
function mp4Url(p) {
  const q = new URLSearchParams();
  q.set('u', p.url);
  q.set('v', 'mp4');
  if (p.audio != null) q.set('a', String(p.audio));
  if (p.sub != null) q.set('s', String(p.sub));
  if (p.startMs) q.set('start', String(Math.round(p.startMs)));
  // A direct copy has no torrent hash, so the remux has no cached track list to map a byte range to
  // a time. Carry its size and duration on the URL instead; without them every seek restarted at 0.
  if (p.sizeBytes) q.set('size', String(Math.round(p.sizeBytes)));
  if (p.durationMs) q.set('dur', String(Math.round(p.durationMs)));
  // HEVC→H.264 transcoding: `tc=1` tells serve() to re-encode video instead of copying packets.
  if (p.transcode) q.set('tc', '1');
  if (p.streamOpening) q.set('linear', '1');
  if (p.audioUrl) {
    q.set('au', p.audioUrl);
    if (p.audioOrd != null) q.set('ao', String(p.audioOrd));
  }
  if (p.audioPlan) q.set('ap', String(p.audioPlan));
  const h = headerLine(p.headers || {});
  if (h) q.set('h', h);
  const ah = headerLine(p.audioHeaders || {});
  if (ah) q.set('ah', ah);
  return '/app/v1/remux?' + q.toString();
}

// ---- embedded subtitles, converted once -------------------------------------------------------------

/**
 * GET /app/v1/subtitle?u=<engine play url>&i=<stream index>
 * A browser subtitle track must be same-origin or CORS-enabled, and it must be WebVTT: an .ass stream
 * inside Matroska is neither. So the hub extracts the track and converts it, and caches the text in
 * memory — the cost is one ffmpeg per copy per subtitle, not per play.
 */
async function subtitle(req, res, u, cors, tracksLookup) {
  const target = u.searchParams.get('u') || '';
  const idx = streamIndex(u.searchParams.get('i'), 's');
  if (!/^https?:\/\//i.test(target) || idx == null) {
    return sendJson(res, cors, 400, { error: 'subtitle needs u and a numeric i' });
  }
  // Same wall as the remux stream: ffmpeg is about to open this URL itself.
  try {
    await checkRemuxInputs([target]);
  } catch (e) {
    return sendJson(res, cors, 403, { error: 'remux target refused', detail: 'address is not a public endpoint' });
  }
  const who = parseEngineUrl(target);
  if (tracksLookup && who.hash) {
    const tracks = tracksLookup(who.hash, who.fileId);
    const t = tracks && (tracks.subtitleTracks || []).find((x) => x.id === 's:' + idx);
    if (tracks && !t) return sendJson(res, cors, 404, { error: 'no such subtitle track', i: idx });
    if (t && !TEXT_SUBS[String(t.codec || '').toLowerCase()]) {
      return sendJson(res, cors, 415, {
        error: 'this subtitle is a picture track, not text', codec: t.codec,
        hint: 'select it by id in a native player instead',
      });
    }
  }
  const key = (who.hash || target) + ':' + idx;
  const hit = subCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) {
    res.writeHead(200, Object.assign({
      'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'public, max-age=600',
    }, cors));
    return res.end(hit.body);
  }
  const id = crypto.randomBytes(4).toString('hex');
  const child = spawnFfmpeg(['-hide_banner', '-loglevel', 'error', '-i', target, '-map', '0:' + idx,
    '-f', 'webvtt', 'pipe:1'], id);
  let body = '';
  let tooBig = false;
  // Why the extractor was stopped before it finished. A subtitle stream inside a cold torrent is read
  // from the beginning of the file, so on a slow swarm hitting the timeout is the normal outcome — and
  // an answer that says "here are your subtitles" while carrying only the WEBVTT header is a lie the
  // player then caches, because a header is a plausible-looking document.
  let cutBy = null;
  const t0 = Date.now();
  child.stdout.on('data', (c) => {
    body += c;
    if (body.length > 4e6) { tooBig = true; cutBy = 'too-large'; killChild(child, 'too-large'); }
  });
  const timer = setTimeout(() => { cutBy = 'timeout'; killChild(child, 'timeout'); }, 20000);
  if (timer.unref) timer.unref();
  child.on('close', (code) => {
    clearTimeout(timer);
    if (res.writableEnded) return;
    const cues = body.replace(/^WEBVTT[^\n]*\r?\n/, '').replace(/\r/g, '').trim();
    if (!cues) {
      log('SUB FAIL', 'id=' + id, 'i=' + idx, 'hash=' + (who.hash || '-').slice(0, 12),
        'reason=' + (cutBy || 'no-cues'), 'elapsed=' + (Date.now() - t0) + 'ms',
        child._stderr() || ('exit ' + code));
      // Nothing reached the player yet is not the same answer as this copy having no subtitles: the
      // first is worth asking again in a few seconds, the second never will be.
      if (cutBy === 'timeout') {
        return sendJson(res, cors, 503, {
          error: 'warming', warming: true, retryAfterMs: 5000, i: idx,
          note: 'this copy has to come off the swarm before its subtitles exist',
        }, { 'Retry-After': '5' });
      }
      return sendJson(res, cors, 404, { error: 'no subtitles to extract', i: idx });
    }
    // Only a finished extraction is worth pinning for ten minutes. A body cut short by the timeout is
    // real subtitles that stop halfway through the film, and caching that is how you get a viewer
    // asking why the captions died at 01:52. Short cache, and say what it is.
    const partial = cutBy === 'timeout';
    if (!partial) {
      if (subCache.size > 40) subCache.clear();
      subCache.set(key, { at: Date.now(), body });
    }
    log('SUB OK', 'id=' + id, 'i=' + idx, 'bytes=' + body.length,
      partial ? 'partial=timeout' : 'complete', 'elapsed=' + (Date.now() - t0) + 'ms');
    res.writeHead(200, Object.assign({
      'Content-Type': 'text/vtt; charset=utf-8',
      'Cache-Control': partial ? 'public, max-age=30' : 'public, max-age=600',
    }, partial ? { 'X-Subtitles-Partial': 'timeout' } : {}, cors));
    res.end(body);
  });
}

// ---- HLS (optional) ---------------------------------------------------------------------------------

/** Register a playlist URL at play time; the ffmpeg starts when the playlist is first requested. */
function hlsUrl(p) {
  const id = crypto.randomBytes(5).toString('hex');
  const dir = path.join(HLS_DIR, id);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* the sweep will say so */ }
  hlsJobs.set(id, {
    params: {
      url: p.url,
      audioIdx: streamIndex(p.audio, 'a'),
      subIdx: streamIndex(p.sub, 's'),
      startMs: p.startMs || 0,
      dir,
      audioUrl: p.audioUrl || '',
      audioOrd: p.audioUrl ? p.audioOrd : null,
      audioPlan: p.audioUrl ? (p.audioPlan || 'aac') : '',
      headers: p.headers || {},
      audioHeaders: p.audioHeaders || {},
      transcode: p.transcode === true,
    },
    plan: p.plan || p.audioPlan || (p.audioUrl ? 'aac' : planFor(p.tracks, streamIndex(p.audio, 'a'))),
    child: null, lastSeen: Date.now(), dir, started: 0,
  });
  return '/app/v1/hls/' + id + '/index.m3u8';
}

async function hlsServe(req, res, u, cors, jobId, file) {
  const job = hlsJobs.get(jobId);
  if (!job) return sendJson(res, cors, 404, { error: 'no such hls job', id: jobId });
  job.lastSeen = Date.now();
  if (!job.child) {
    // The spawn gate, same as the mp4 path: hlsUrl registered the job at play time, but the ffmpeg
    // only exists once the playlist is first asked for, so the input URLs are proven here, at spawn.
    try {
      await checkRemuxInputs([job.params.url, job.params.audioUrl]);
    } catch (e) {
      return sendJson(res, cors, 403, { error: 'remux target refused', detail: 'address is not a public endpoint' });
    }
    const args = baseArgs(job.params, job.plan, 'hls');
    const child = spawnFfmpeg(args, jobId);
    job.child = child;
    job.started = Date.now();
    children.set(jobId, { child, url: job.params.url, hash: parseEngineUrl(job.params.url).hash, started: job.started, mode: 'hls', plan: job.plan, note: 'hls' });
    child.on('close', (code) => {
      children.delete(jobId);
      job.child = null;
      log('REMUX END', 'id=' + jobId, 'mode=hls', 'cause=' + (child._killedBy || 'ffmpeg-exit-' + code),
        'elapsed=' + (Date.now() - job.started) + 'ms', child._stderr() || '');
    });
    log('REMUX START', 'id=' + jobId, 'container=hls', 'file=' + file);
  }
  const safe = String(file || '').replace(/[^A-Za-z0-9._-]/g, '');
  const full = path.join(job.dir, safe);
  if (!full.startsWith(job.dir)) return sendJson(res, cors, 400, { error: 'bad file name' });
  let waited = 0;
  const poll = setInterval(() => {
    waited += 200;
    // ffmpeg creates init.mp4 (and the first playlist) empty and fills it a moment later. Treating
    // existence as readiness answered the very first HLS request with a 200 and zero bytes, which is
    // indistinguishable from a broken stream to a player. Wait for the first byte instead.
    let size = 0;
    try { size = fs.existsSync(full) ? fs.statSync(full).size : 0; } catch (e) { size = 0; }
    if (size > 0) {
      clearInterval(poll);
      const type = /\.m3u8$/.test(safe) ? 'application/vnd.apple.mpegurl'
        : /\.mp4$|\.m4s$/.test(safe) ? 'video/iso.segment' : 'video/mp2t';
      res.writeHead(200, Object.assign({ 'Content-Type': type, 'Cache-Control': 'no-store' }, cors));
      // ffmpeg runs with delete_segments and the idle sweeper rmSyncs the whole directory, so a segment
      // can vanish between the stat above and this open — and a ReadStream error with no listener is an
      // uncaught exception, which on a hub with no supervisor is every screen on the house going dark.
      const stream = fs.createReadStream(full);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    } else if (waited > 15000 || !job.child) {
      clearInterval(poll);
      sendJson(res, cors, 404, { error: 'segment not ready', waitedMs: waited });
    }
  }, 200);
  if (poll.unref) poll.unref();
  res.on('close', () => { job.lastSeen = Date.now(); });
}

// A hub that stops mid-remux must not leave an ffmpeg behind reading a torrent: the engine counts that
// reader as a viewer holding the torrent open, and nothing else on this machine will ever close it.
// `exit` is the one hook that catches every way this hub stops — core/store.js answers SIGINT and SIGTERM
// with a flush and a process.exit — and it must be synchronous, so this is a direct SIGKILL rather than the
// polite two-stage killChild, whose second stage is a timer that will never run again.
process.on('exit', () => {
  for (const entry of children.values()) {
    try {
      if (entry.child && entry.child.exitCode === null) entry.child.kill('SIGKILL');
    } catch (e) { /* already gone */ }
  }
  for (const job of hlsJobs.values()) {
    try {
      if (job.child && job.child.exitCode === null) job.child.kill('SIGKILL');
    } catch (e) { /* already gone */ }
  }
});

// An HLS job nobody asks for any more is a running ffmpeg and a directory of segments: both must go.
const sweep = setInterval(() => {
  const now = Date.now();
  for (const [id, job] of hlsJobs) {
    if (now - job.lastSeen < HLS_IDLE_MS) continue;
    if (job.child) killChild(job.child, 'idle');
    hlsJobs.delete(id);
    try { fs.rmSync(job.dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    log('REMUX END', 'id=' + id, 'mode=hls', 'cause=idle', 'after=' + (now - job.started) + 'ms');
  }
}, 30000);
if (sweep.unref) sweep.unref();

function status() {
  return {
    bin: FFMPEG_BIN,
    binFound: binSeen.found,
    binVersion: binSeen.version,
    binNote: binSeen.note,
    active: children.size,
    max: MAX_CHILDREN,
    rejected,
    hlsJobs: hlsJobs.size,
    running: Array.from(children.entries()).map(([id, c]) => ({
      id, mode: c.mode, audio: c.plan, hash: (c.hash || '-').slice(0, 12),
      liveMs: Date.now() - c.started, url: String(c.url).slice(0, 96),
    })),
    limits: { STALL_MS, AUDIO_KBPS, HLS_SEGMENT_SEC, HLS_WINDOW, HLS_IDLE_MS },
  };
}

checkBin();

module.exports = {
  serve, subtitle, hlsUrl, hlsServe, mp4Url, status, checkBin, localVideoFormat,
  parseEngineUrl, streamIndex, planFor, openingFailed,
  // The ffmpeg argument list, exposed so a gate can assert what a donor mix actually asks for — one video
  // stream from the picture, audio from the second input, nothing that would pull a second picture. The
  // owner's ruling behind task-22 is a bandwidth claim; this is the only place it can be proven without
  // spawning ffmpeg.
  baseArgs,
  // `FIRST_BYTE_MS` travels in the manifest: a client that decides whether a silent
  // stream is still warming or already dead should ask the hub how long it waits, not guess.
  limits: { MAX_CHILDREN, STALL_MS, AUDIO_KBPS, FIRST_BYTE_MS },
};
