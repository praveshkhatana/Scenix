/**
 * js/player.js — feature playback. One API, two interchangeable backends.
 *
 * The app talks to a controller: `start / pause / resume / toggle / seek / retry / setAudio / setSub / setSpeed /
 * setQuality / stop`, and reads what is happening through events (`ready, position, buffering, tracks,
 * error, ended`). Nothing outside this module touches a media element, and nothing outside it posts to
 * `/app/v1/play`. That is what lets the picture change technology without the product changing.
 *
 * Two backends, chosen once by feature detection:
 *
 *   NativeBackend — the TV shell (`window.Scenix` exists). Our best copies are Matroska with HEVC 10-bit
 *     and E-AC3, which a WebView cannot be relied on to decode and cannot switch tracks in mid-film. The
 *     shell's own player already does codecs, track selection, retries and ASS subtitles, so the page
 *     draws only the chrome and the picture sits behind it. We ask the hub for `container:"any"` here:
 *     the native player wants the file exactly as the swarm has it, no re-mux.
 *
 *   VideoBackend — a plain browser (laptop, phone, or the page opened directly). It asks the hub for
 *     `container:"mp4"` so the hub re-muxes into something Safari and Chrome can actually play, because
 *     Matroska in a browser is a coin toss.
 *
 * Trailer previews on cards and the billboard stay on DOM `<video>` in both cases (js/preview.js) —
 * they are 360p H.264/AAC, and starting and stopping one instantly is better done in the page than by
 * opening a second native surface.
 */

import { api, apiUrl, streamUrl } from '/ui/js/api.js';
import { createWatchdog, prematureEnd } from '/ui/js/stall.js';
import { shell, session, effectivePrefs } from '/ui/js/state.js';
import { token } from '/ui/js/theme.js';
import { mainSurface } from '/ui/js/video.js';

/*
 * Which video codecs this browser can actually put on screen, asked of the media stack instead of
 * guessed from a user-agent string. This chooses which copies can play directly and which need a
 * hub conversion. An empty list keeps the existing API's unconstrained selection.
 */
const CODEC_PROBES = [
  ['h264', 'video/mp4; codecs="avc1.4d0028"'],
  ['hevc', 'video/mp4; codecs="hvc1.1.6.L153.B0"'],
  ['av1', 'video/mp4; codecs="av01.0.05M.08"'],
  ['vp9', 'video/mp4; codecs="vp09.00.10.08"'],
];
// ffprobe and a container label spell these differently from a capability check; both sides collapse
// to the same family name before anyone compares them.
const CODEC_SPELLINGS = {
  avc: 'h264', avc1: 'h264', 'h.264': 'h264',
  h265: 'hevc', hvc1: 'hevc', hev1: 'hevc', x265: 'hevc', 'h.265': 'hevc',
};
let codecAnswer = null;
function playableCodecs() {
  if (codecAnswer) return codecAnswer;
  const ok = [];
  const media = document.createElement('video');
  for (const [name, mime] of CODEC_PROBES) {
    if (media.canPlayType(mime)) ok.push(name);
  }
  codecAnswer = ok;
  return ok;
}
function codecFamily(name) {
  const n = String(name || '').toLowerCase().trim();
  return CODEC_SPELLINGS[n] || n || null;
}
/** Unknown codec or unchecked browser: assume it may play, rather than refusing a film we have not measured. */
function canPlayVideo(codec) {
  const list = playableCodecs();
  if (!codec || !list.length) return true;
  return list.includes(codecFamily(codec));
}

/*
 * Whether an address answers with something a <video> element can open. The element reports every
 * unusable body as the same bare code 4 with readyState 0, so the address is asked what it is before
 * the element commits to it: one ranged GET, cancelled unread. Only a proven non-media body is
 * refused — a timeout, a network error, or a cross-origin address this page may not read attaches
 * anyway, because a <video src> owes no CORS favour and a cold copy simply holds the connection.
 */
// Ten seconds is generous for a same-origin header: the hub answered a buffered range in 5ms when
// measured, so anything still silent after ten seconds is a cold hold the element should inherit,
// not a verdict the probe gets to make.
const PROBE_MEDIA_TIMEOUT_MS = 10000;
/* Playlist manifests answer as media too: a live seat is a playlist address by design, so scoring an
   m3u8 answer "not media" carded viewers on a channel the hub was serving just fine. */
const MEDIA_CT = /^(video\/|audio\/|application\/(ogg|octet-stream|mp4|quicktime|x-matroska|webm|vnd\.apple\.mpegurl|x-mpegurl))/;
const JUNK_CT = /^(text\/|application\/(json|xml|html|xhtml)\b)/;

async function probeMedia(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PROBE_MEDIA_TIMEOUT_MS);
  let res = null;
  try {
    res = await fetch(url, { method: 'GET', headers: { range: 'bytes=0-0' }, cache: 'no-store', signal: ctl.signal });
  } catch (e) {
    clearTimeout(timer);
    // Network, CORS, or our own timeout: unproven, not refused. The element takes it from here.
    return { ok: true, unverified: true };
  }
  clearTimeout(timer);
  const status = res.status;
  const ct = String(res.headers.get('content-type') || '').trim().toLowerCase();
  let warmHint = 0;
  if (!res.ok || JUNK_CT.test(ct) || (ct && !MEDIA_CT.test(ct))) {
    // Read the little body only when the answer is already suspect: a 503 from the hub carries its own
    // retry hint, and a JSON or HTML body is the proof this is not media at all.
    let warming = status === 503;
    try {
      const j = await res.clone().json();
      if (j && typeof j === 'object') {
        if (j.warming === true) warming = true;
        const hint = Number(j.retryAfterMs);
        if (Number.isFinite(hint) && hint > 0) warmHint = hint;
        if (typeof j.error === 'string' && j.error) {
          try { await res.body.cancel(); } catch (e2) { /* best-effort */ }
          return { ok: false, status, contentType: ct, warming, retryAfterMs: warmHint, message: j.error };
        }
      }
    } catch (e) { /* not JSON: the content type already told the story */ }
    try { await res.body.cancel(); } catch (e) { /* cancelling is best-effort */ }
    if (status === 503 || status === 502 || status === 504 || status === 429) {
      return { ok: false, status, contentType: ct, warming: true, retryAfterMs: warmHint, message: 'The hub is not serving this copy yet' };
    }
    if (status === 404 || status === 410) return { ok: false, status, contentType: ct, message: 'This stream address is no longer served' };
    if (JUNK_CT.test(ct) || (ct && !MEDIA_CT.test(ct))) {
      return { ok: false, status, contentType: ct, message: 'The stream answered ' + (ct.split(';')[0] || ('HTTP ' + status)) + ', not media' };
    }
    return { ok: false, status, contentType: ct, message: 'The stream address answered ' + status };
  }
  try { await res.body.cancel(); } catch (e) { /* cancelling is best-effort */ }
  return { ok: true, status, contentType: ct };
}

/* ------------------------------------------------------------------ events */

function emitter() {
  const handlers = new Map();
  return {
    on(evt, cb) {
      if (!handlers.has(evt)) handlers.set(evt, []);
      handlers.get(evt).push(cb);
      return () => {
        const arr = handlers.get(evt) || [];
        const i = arr.indexOf(cb);
        if (i >= 0) arr.splice(i, 1);
      };
    },
    emit(evt, data) {
      for (const cb of (handlers.get(evt) || []).slice()) {
        try { cb(data); } catch (e) { console.error('[scenix] player listener', evt, e); }
      }
    },
  };
}

/* ------------------------------------------------------- normalising tracks */

function normAudio(list) {
  return (Array.isArray(list) ? list : []).map((t, i) => ({
    id: String(t.id !== undefined ? t.id : `a${i}`),
    language: t.language || '',
    title: t.title || '',
    codec: t.codec || '',
    default: !!t.default,
    kind: 'embedded',
  }));
}

function sameAudioLanguage(left, right) {
  const a = String(left || '').trim().toLowerCase().split(/[-_]/)[0];
  const b = String(right || '').trim().toLowerCase().split(/[-_]/)[0];
  if (!a || !b || a === 'und' || b === 'und') return false;
  return a === b || (a.length === 2 && b.startsWith(a)) || (b.length === 2 && a.startsWith(b));
}

function normText(list) {
  return (Array.isArray(list) ? list : []).map((t, i) => ({
    id: String(t.id !== undefined ? t.id : `s${i}`),
    language: t.language || '',
    title: t.title || '',
    url: t.url || '',
    kind: t.url ? 'external' : 'embedded',
  }));
}

/* ---------------------------------------------------------- NativeBackend */

class NativeBackend {
  constructor(emit) {
    this.emit = emit;
    this.s = shell();
    this.last = { positionMs: 0, bufferedMs: 0, durationMs: 0, playing: false };
    this.bound = [];
    const listen = (name, fn) => {
      const h = (e) => fn((e && e.detail) || {});
      document.addEventListener(name, h);
      this.bound.push([name, h]);
    };
    listen('scenix:ready', (d) => { this.merge(d); emit('ready', d); });
    listen('scenix:position', (d) => { this.merge(d); emit('position', this.state()); });
    listen('scenix:tracks', (d) => emit('tracks', { audio: normAudio(d.audio), text: normText(d.text) }));
    listen('scenix:buffering', (d) => emit('buffering', { buffering: !!d.buffering, seeders: d.seeders }));
    listen('scenix:error', (d) => emit('error', {
      code: d.code,
      message: d.message || 'The player stopped',
      waiting: !!d.waiting,
    }));
    listen('scenix:ended', (d) => { this.merge(d); emit('ended', d); });
    this.poll = setInterval(() => {
      const st = this.state();
      if (st.durationMs || st.positionMs) emit('position', st);
    }, token('player', 'progressPostMs', 10000) > 0 ? 1000 : 1000);
  }

  merge(d) {
    if (!d) return;
    if (d.positionMs !== undefined && d.positionMs !== null) this.last.positionMs = Number(d.positionMs) || 0;
    if (d.bufferedMs !== undefined && d.bufferedMs !== null) this.last.bufferedMs = Number(d.bufferedMs) || 0;
    if (d.durationMs !== undefined && d.durationMs !== null) this.last.durationMs = Number(d.durationMs) || 0;
    if (d.playing !== undefined) this.last.playing = !!d.playing;
    if (d.videoWidth) this.last.videoWidth = d.videoWidth;
    if (d.videoHeight) this.last.videoHeight = d.videoHeight;
  }

  get name() { return 'native'; }
  /** The native decoder takes the container as the torrent has it — no re-mux on the hub. */
  get container() { return 'any'; }
  /** It decodes whatever the file holds, so it puts no constraint on which copy the hub picks. */
  codecs() { return []; }

  call(fn, ...args) {
    const s = this.s;
    if (!s || typeof s[fn] !== 'function') return null;
    try { return s[fn](...args); } catch (e) { console.error('[scenix] Scenix.' + fn, e); return null; }
  }

  load(target, opts) {
    const payload = {
      url: target.url || apiUrl(target.proxiedUrl || ''),
      headers: target.headers || {},
      positionMs: opts.positionMs || 0,
      durationMs: opts.durationMs || target.durationMs || 0,
      title: opts.title || target.title || '',
      audio: opts.audio || undefined,
      sub: opts.sub || undefined,
      subs: (opts.subs || []).map((s) => ({ url: s.url, language: s.language, label: s.label || s.title })),
      type: opts.type || 'movie',
      season: opts.season,
      episode: opts.episode,
      // Which audio and subtitle languages this household asks for, in its own order. Without them the
      // shell's track selector falls back to the Android locale, so a Hindi-first viewer on an English
      // menu system gets whatever the file's packager happened to flag as default.
      audioLanguages: ((effectivePrefs().audioLanguages) || [])
        .join(','),
      subtitleLanguages: ((effectivePrefs().subtitleLanguages) || [])
        .join(','),
      torrent: target.torrent || undefined,
      kind: target.kind || undefined,
    };
    const json = JSON.stringify(payload);
    this.last = { positionMs: payload.positionMs, bufferedMs: 0, durationMs: payload.durationMs, playing: true };
    // The shell may expose this as play(json) or play(object); accept either without assuming.
    const r = this.call('play', json);
    if (r === null && typeof this.s.play !== 'function') {
      this.emit('error', { code: 'no-native-player', message: 'The TV player is not responding' });
    }
  }

  play() { this.call('resume'); this.call('play'); }
  pause() { this.call('pause'); }
  seek(ms) { this.call('seek', Math.max(0, Math.round(ms))); this.last.positionMs = ms; }
  stop() { this.call('stop'); }
  setRate(x) { this.call('setSpeed', x); }
  /**
   * The shell's real track switch is `select(trackId)` with the container's own stream index — `a:21`,
   * `s:01`, or `off` — measured on the BRAVIA. `setAudio`/`setSub` are kept as a fallback for an older
   * shell, but a track id from the hub or from scenix:tracks goes to `select` first, or nothing changes.
   */
  setAudio(id) {
    /* "Auto" is a real choice, not a refusal: the shell's own `select` understands `auto` the way
       setSub does, so a falsy or 'auto' id has to reach `select` instead of returning false and
       leaving the previous track locked in — the Audio sheet's Auto row was dead on native/TV for
       exactly that reason. Older shells keep the setAudio fallback, as with setSub. */
    const track = (id === null || id === undefined || id === 'auto') ? 'auto' : String(id);
    if (this.s && typeof this.s.select === 'function') return this.call('select', track) !== null;
    return this.call('setAudio', id) !== null;
  }
  setSub(id) {
    const track = (id === null || id === undefined) ? 'off' : String(id);
    if (this.s && typeof this.s.select === 'function') return this.call('select', track) !== null;
    return this.call('setSub', id) !== null;
  }
  /** Caps an adaptive ladder only; a progressive copy needs a fresh /app/v1/play (js/screens/player.js). */
  setQuality(height) { return this.call('setQuality', height) !== null; }
  /** Keeps native captions out from under our own control bar. */
  setSubMargin(px) { return this.call('setSubMarginBottom', px) !== null; }

  state() {
    const raw = this.call('state');
    if (raw && typeof raw === 'object') { this.merge(raw); return { ...this.last }; }
    if (typeof raw === 'string' && raw) {
      try { this.merge(JSON.parse(raw)); } catch (e) { /* keep the last known state */ }
    }
    return { ...this.last };
  }

  dispose() {
    clearInterval(this.poll);
    for (const [name, h] of this.bound) document.removeEventListener(name, h);
    this.bound = [];
  }
}

/* ----------------------------------------------------------- VideoBackend */

class VideoBackend {
  constructor(emit) {
    this.emit = emit;
    // js/video.js owns the product's only two <video> elements; the film one is created there and
    // adopted here so the count can never drift to three.
    const made = mainSurface();
    this.host = made.div.parentNode;
    this.div = made.div;
    this.video = made.video;
    // Where the response we are reading starts inside the title, and what the title's length is. A stream
    // the hub is still generating gives the element neither, so these come from us. See load().
    this.baseMs = 0;
    this.durationMs = 0;
    this.srcUrl = '';
    this.baseUrl = '';
    this.rewindable = false;
    this.everDecoded = false;
    this.loadVersion = 0;
    // Every <track> element we create, by the id its row carries. The browser hands back TextTrack
    // objects from video.textTracks and those know nothing of properties we attached to the element,
    // so identity lives here where we can still reach it.
    this.subEls = new Map();
    // Captions are drawn by us, not by the engine's track renderer: that renderer pins words to the
    // bottom edge of the element, which on a phone lands behind the wrapped control grid and on a TV
    // under the clock row. The overlay lives in this surface, over the picture and under every chrome
    // panel, so captions keep their own place on every device while the controls come and go.
    this.capsEl = document.createElement('div');
    this.capsEl.className = 'ply-caps';
    this.capsEl.setAttribute('aria-hidden', 'true');
    this.div.appendChild(this.capsEl);
    this.cueId = null;
    this.cueList = [];
    this.cueWrapper = null;
    this.cueShown = '';
    this.capsBottomPx = -1;
    // The bottom chrome is built after this backend, so its height is watched from the position tick
    // instead of from a hook fired once at startup: captions follow the bar into hiding and back out.
    this.resumeSeek = null;
    this.video.muted = false;

    const v = this.video;
    v.addEventListener('waiting', () => emit('buffering', { buffering: true }));
    v.addEventListener('stalled', () => emit('buffering', { buffering: true, stalled: true }));
    v.addEventListener('canplay', () => {
      if (this.audioSelection) this.selectAudio(this.audioSelection);
      emit('buffering', { buffering: false });
    });
    v.addEventListener('playing', () => { this.everDecoded = true; emit('buffering', { buffering: false }); });
    v.addEventListener('ended', () => emit('ended', this.state()));
    // Play and pause leave together from the one element that knows both truths, so a watch party's
    // roster flips with the picture instead of on the next slow beat.
    v.addEventListener('play', () => emit('playstate', true));
    v.addEventListener('pause', () => emit('playstate', false));
    v.addEventListener('error', () => {
      if (!this.srcUrl) return;
      const e = v.error || {};
      // A remux answer that died before its first frame is almost always the hub saying it has no video
      // for us yet. The element sees an unusable body either way and cannot read the hub's reason, so that
      // guess lives here: the two need different words, because one asks the viewer to wait and re-ask,
      // while only a copy that failed after it started gets sent away in search of another.
      // A copy the hub is still warming costs us the whole first-byte window before the element gives up,
      // while one it refuses outright comes back in under a second. Timing is what tells those apart from
      // the bare code, so patience is only offered when the wait really happened.
      const waited = Date.now() - (this.srcAt || 0);
      // The hub says how long it waits for a first byte; anything that failed after that window was refused
      // at the end of the wait, and anything that failed sooner never survived the wait at all.
      const warmingMs = Number((session.manifest && session.manifest.remux
        && session.manifest.remux.warmingMs) || 25000);
      /* A copy that closed without ever handing over a byte is the hub running out of copies, not the browser
         lacking a decoder: the picker only offers codecs this element can draw, so naming the browser sends
         the viewer to a quality menu that cannot help them. Only a file that proved unreadable after some
         bytes landed keeps the blame. Fast enough to deserve a silent hop to another copy is a separate
         question answered by the screen below, which watches for this flag. */
      const starved = !this.everDecoded && v.buffered.length === 0 && v.networkState === 3;
      const patientEnough = waited >= Math.max(2000, warmingMs - 1500);
      const waiting = this.rewindable && !this.everDecoded && (e.code === 4 || e.code === 2) && patientEnough;
      const starvedFast = starved && !patientEnough && (e.code === 4 || e.code === 2);
      const why = (waiting || starvedFast) ? 'Nothing arrived from this copy yet'
        : e.code === 4 ? 'This browser cannot open this file'
        : e.code === 3 ? 'The stream broke while decoding'
        : e.code === 2 ? 'The hub stopped sending data'
        : 'The stream could not be opened';
      emit('error', { code: String(e.code || ''), message: why, waiting, starvedFast });
    });
    v.addEventListener('loadedmetadata', () => emit('ready', {
      durationMs: (v.duration || 0) * 1000, videoWidth: v.videoWidth, videoHeight: v.videoHeight,
    }));
    v.addEventListener('resize', () => emit('resize'));
    this.tick = setInterval(() => {
      if (!v.isConnected) return;
      this.capsTick();
      emit('position', this.state());
    }, 500);
    this.tracksUnsub = null;
  }

  get name() { return 'video'; }
  /** Progressive files use MP4. A browser with an HLS decoder can also use a checked playlist. */
  get container() { return 'mp4'; }
  get nativeHls() { return !!this.video.canPlayType('application/vnd.apple.mpegurl'); }
  /** What this browser can draw, declared so the picker never offers a codec it would only buffer. */
  codecs() { return playableCodecs(); }

  /**
   * The address this element actually opens. A live channel arrives as a playlist address carrying the
   * provider's own headers, and the hub hands the playlist through untouched because the playlist-checking
   * path belongs to finished titles. Every browser but Safari reads such a playlist only through a
   * decoder it does not ship, so where the element has none the address is handed to the hub's remux
   * endpoint instead: ffmpeg reads the playlist as an input, copies the picture, and streams a fragmented
   * MP4 this element opens from a plain `src`. The headers travel along as `h=`, the format the endpoint
   * pins them with. Anything that is not a playlist — a progressive file, a copy the hub already re-muxed,
   * a browser with its own HLS decoder — keeps the address it had.
   */
  channelSource(target) {
    const plain = streamUrl(target);
    /* canPlayType over-claims: measured on this fleet's Edge, it answers truthy for
       application/vnd.apple.mpegurl, so nativeHls read true and the playlist went to the element plain.
       The probe then met a 206 manifest and scored it "not media", while the remux endpoint streamed the
       same channel at 7.6 Mbps. Chromium-family engines therefore take the remux seat for playlists;
       engines with a real HLS decoder (Safari) keep the plain address. */
    const chromiumFamily = /chrome|chromium|edg/i.test(navigator.userAgent);
    if (target.remuxed || (this.nativeHls && !chromiumFamily)) return plain;
    const isPlaylist = String(target.kind || '') === 'hls'
      || /\.m3u8(\?|#|$)/i.test(plain)
      || /\.m3u8(\?|#|$)/i.test(String(target.url || ''));
    if (!isPlaylist) return plain;
    /* The source the remux endpoint can dial: the provider's absolute address, else the one carried
       inside the proxy address the hub built. A hub-relative address cannot be proved public and is left
       to the proxy path it came from, which is where it would have failed anyway. */
    let source = '';
    if (/^https?:/i.test(String(target.originUrl || ''))) source = String(target.originUrl);
    else if (/^https?:/i.test(String(target.url || ''))) source = String(target.url);
    else {
      const m = /[?&]u=([^&]+)/.exec(plain);
      if (m) {
        try { source = decodeURIComponent(m[1]); } catch (e) { source = m[1]; }
        if (source && !/^https?:/i.test(source)) {
          try { source = new URL(source, window.location.href).href; } catch (e) { source = ''; }
        }
      }
    }
    if (!/^https?:/i.test(source)) return plain;
    const headers = target.headers || {};
    const pinned = Object.entries(headers).map(([k, val]) => `${k}:${val}`).join('||');
    return apiUrl('/app/v1/remux?u=' + encodeURIComponent(source) + '&v=mp4'
      + (pinned ? '&h=' + encodeURIComponent(pinned) : ''));
  }

  /**
   * A re-muxed stream has no length to hand the browser - the hub is generating it as it goes - so the
   * element reports one seekable position, zero, and writing `currentTime` anywhere else snaps playback back
   * to the beginning. Measured in a real browser: pressing forward ten seconds at fourteen seconds in came
   * out at 1.3 seconds. So a position we cannot reach inside this response is reached by asking the hub for
   * a stream that starts there (`&start=`, which it honours with an input seek) and remembering that this
   * response begins partway into the title. Every position we report or aim at is then offset by that base.
   */
  load(target, opts) {
    const url = this.channelSource(target);
    if (!url) { this.emit('error', { code: 'no-url', message: 'The hub gave no stream address' }); return; }
    const version = ++this.loadVersion;
    this.playWhenReady = opts.playWhenReady !== false;
    this.clearResumeSeek();
    this.everDecoded = false;
    this.audioSelection = target.remuxed ? null
      : target.audioTracks?.find((track) => track.id === opts.audio) || null;
    // The hub's figure seeds this until the element measures the real one; state() then promotes the
    // measurement for un-offset loads, so this seed is only ever the pre-metadata estimate.
    this.durationMs = Number(target.durationMs) || 0;
    this.baseMs = Number(target.ladder?.startMs ?? target.remux?.startMs) || 0;
    const at = Math.max(0, Number(opts.positionMs) || 0);
    this.baseUrl = url; // the address with no offset written onto it yet
    this.srcUrl = url;  // by default this response starts at the beginning of the title
    this.srcAt = Date.now();
    this.rewindable = /\/app\/v1\/remux([?]|$)/.test(url); // only this endpoint takes a start time
    if (this.rewindable) {
      this.srcUrl = this.at(this.baseUrl, at);
      this.baseMs = at;
    } else if (at > this.baseMs) this.seekAfterLoad(at);
    this.attach(version);
  }

  /**
   * Put the address on the element only after proving it answers with media. Measured on a live play:
   * the hub's buffer address answered while the copy was still warming, the element attached the body,
   * parsed nothing, and reported the bare code 4 with readyState 0 — the same face as a codec this
   * browser cannot draw, with neither able to tell the other apart. A probe that meets no media does
   * not spend the seat on the element: it says so, and the retry it names re-asks the hub, because
   * re-attaching the same address meets the same body.
   */
  async attach(version) {
    const v = this.video;
    /* A confirmed play answer can still meet a buffer that is not ready: the hub answers 503 while it
       pre-buffers the first seconds. That is genuine warming, and warming gets patience — the hub's own
       hint, honoured and capped at eight seconds, for up to twenty-four seconds of asking. Measured on
       the live hub a pre-buffer reached thirteen megabytes in about twenty seconds, so a poll inside
       this window attaches the moment the copy can carry the picture instead of carding the viewer.
       A body that is provably not media is refused at once; a timeout or an address the page may not
       read attaches anyway, because the element tolerates a cold hold and <video src> owes no CORS. */
    const WARM_POLL_BUDGET_MS = 24000;
    // A one-byte remux probe starts a second FFmpeg and immediately kills it.
    let verdict = this.rewindable ? { ok: true } : await probeMedia(this.srcUrl);
    const asked = Date.now();
    while (!verdict.ok && verdict.warming && Date.now() - asked < WARM_POLL_BUDGET_MS) {
      const hint = Number(verdict.retryAfterMs);
      const wait = Number.isFinite(hint) && hint > 0 ? Math.min(8000, Math.max(500, hint)) : 2000;
      await new Promise((r) => setTimeout(r, wait));
      if (version !== this.loadVersion) return; // a newer load superseded this one while it waited
      verdict = await probeMedia(this.srcUrl);
    }
    if (version !== this.loadVersion) return;
    // The wait the element will be judged on starts when bytes were promised, not when the probe began.
    this.srcAt = Date.now();
    if (!verdict.ok) {
      this.emit('error', {
        code: verdict.warming ? 'warming' : 'non-media',
        message: verdict.message,
        waiting: true,
        retryAfterMs: Number(verdict.retryAfterMs) || 0,
        renegotiate: true,
      });
      return;
    }
    v.src = this.srcUrl;
    v.load();
    if (this.playWhenReady) this.play(version);
  }

  play(version = this.loadVersion) {
    this.playWhenReady = true;
    this.video.play()?.catch((error) => {
      if (version === this.loadVersion && error?.name === 'NotAllowedError') {
        this.emit('error', { code: 'autoplay', message: 'Press play to start' });
      }
    });
  }
  pause() { this.playWhenReady = false; this.video.pause(); }
  /**
   * Ask the same address again. A cold copy is not a broken one: what the hub said was "the swarm has not
   * given me this file yet", and the honest answer is to wait a moment and re-ask where we left off rather
   * than lose the seat and go hunting for another copy.
   */
  retry(position = this.state().positionMs) {
    if (!this.srcUrl) return;
    this.loadVersion++;
    this.clearResumeSeek();
    this.everDecoded = false;
    this.srcAt = Date.now();
    const v = this.video;
    if (this.rewindable) {
      this.baseMs = position;
      this.srcUrl = this.at(this.baseUrl, position);
    } else if (position > 0) this.seekAfterLoad(position);
    try { v.src = this.srcUrl; v.load(); } catch (e) { /* a detached element cannot be reloaded */ }
    const p = v.play();
    if (p && p.catch) p.catch(() => {});
  }
  /** This response's address, with the point inside the title it starts at written onto it. */
  at(base, ms) {
    const url = new URL(base, window.location.href);
    url.searchParams.set('start', String(Math.round(ms)));
    return url.href;
  }
  /** Where a title position sits inside the response we are currently reading. */
  localTo(ms) { return (ms - this.baseMs) / 1000; }
  /** Is that spot already ours to play without asking the hub again? */
  reachable(ms) {
    const v = this.video;
    const want = this.localTo(ms);
    if (want < 0) return false;
    const inRanges = (ranges) => {
      try {
        for (let i = 0; i < ranges.length; i++) if (want >= ranges.start(i) - 1 && want <= ranges.end(i)) return true;
      } catch (e) { /* no ranges at all */ }
      return false;
    };
    return inRanges(v.buffered) || (!this.rewindable && v.seekable.length > 0 && v.seekable.end(v.seekable.length - 1) > 1 && inRanges(v.seekable));
  }
  /**
   * Whether this response can land at that spot without asking the hub again. A re-muxed stream can be
   * restarted anywhere; a proxied one reports a single seekable position and can only land where its
   * ranges already reach. The controller asks this before it writes `currentTime`, because a write the
   * element silently refuses is how a seek used to snap back and leave the cover up.
   */
  canLandHere(ms) { return this.rewindable || this.reachable(ms); }
  seek(ms) {
    const at = Math.max(0, Math.round(ms));
    if (!this.rewindable || this.reachable(at)) {
      try { this.video.currentTime = this.localTo(at); return; } catch (e) { /* fall through to a restart */ }
    }
    if (!this.baseUrl) return;
    // Restart the stream at that point. The picture keeps playing while the hub opens the new one.
    this.baseMs = at;
    this.loadVersion++;
    this.clearResumeSeek();
    this.srcAt = Date.now();
    this.everDecoded = false;
    const wasPlaying = this.playWhenReady;
    // The loaded address moves with the offset, so a later retry lands back here instead of at the start.
    this.srcUrl = this.at(this.baseUrl, at);
    this.video.src = this.srcUrl;
    try { this.video.load(); } catch (e) { /* ignore */ }
    // A re-open is a fresh press as far as the screen is concerned: without this announcement the wait
    // over the new open keeps wearing the old open's last word - or silence - while the hub pays its
    // cold-offset toll. Announcing lets the screen re-arm its counted wait exactly where _negotiate
    // would have, instead of inventing a second narrative for the same silence.
    this.emit('negotiating', { identity: 'reopen' });
    if (wasPlaying) this.play();
  }
  stop() {
    const v = this.video;
    this.loadVersion++;
    this.clearResumeSeek();
    this.srcUrl = '';
    try { v.pause(); } catch (e) { /* ignore */ }
    v.removeAttribute('src');
    try { v.load(); } catch (e) { /* ignore */ }
  }
  clearResumeSeek() {
    if (this.resumeSeek) this.video.removeEventListener('loadedmetadata', this.resumeSeek);
    this.resumeSeek = null;
  }
  seekAfterLoad(position) {
    this.resumeSeek = () => {
      this.clearResumeSeek();
      try { this.video.currentTime = this.localTo(position); } catch (e) { /* nonseekable stream */ }
    };
    this.video.addEventListener('loadedmetadata', this.resumeSeek);
  }
  setRate(x) { try { this.video.playbackRate = x; } catch (e) { /* ignore */ } }
  setAudio(id, language) {
    const selection = { id, language };
    if (!this.selectAudio(selection)) return false;
    this.audioSelection = selection;
    return true;
  }
  selectAudio({ id, language }) {
    // Chrome exposes no audioTracks object; the hub does the switching for us instead.
    const list = this.video.audioTracks;
    if (!list || !list.length) return false;
    const tracks = Array.from(list);
    const hasLanguage = !!language && language !== 'und';
    const match = tracks.find((track) => String(track.id) === String(id)
      && (!hasLanguage || sameAudioLanguage(track.language, language)))
      || (hasLanguage && tracks.find((track) => sameAudioLanguage(track.language, language)));
    if (!match) return false;
    for (const track of tracks) track.enabled = track === match;
    return true;
  }
  setSub(id) {
    // Elements stay loaded but never drawn: the overlay renders the words, so a track left in 'showing'
    // would put every caption twice — once at the element's bottom edge and once over the picture.
    for (const elx of this.subEls.values()) setTrackMode(elx, 'hidden');
    if (id === null) {
      this.requestCues(null);
      return true;
    }
    const found = this.subEls.has(String(id));
    this.requestCues(String(id));
    return found;
  }

  /** Points the overlay at one subtitle: an element-backed file when the id is ours, else the container
      caption track the browser decoded itself. File bodies are fetched once and kept raw beside the
      converted copies, so every later offset re-parses from the untouched bytes instead of piling shift
      on top of shift. */
  requestCues(sel) {
    const key = String(sel == null ? '' : sel);
    const cache = this.subTextCache || (this.subTextCache = new Map());
    this.cueWrapper = null;
    this.cueList = [];
    this.cueShown = '';
    this.capsShow('');
    if (!key) { this.cueId = null; return; }
    this.cueId = key;
    const elx = this.subEls.get(key);
    const raw = cache.get(key);
    if (elx && elx.src) {
      if (raw != null) { this.cueList = parseCues(raw, this.subDelayMs || 0); this.capsLayout(); return; }
      fetch(elx.src)
        .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
        .then((text) => {
          cache.set(key, text);
          if (this.cueId === key) this.cueList = parseCues(text, this.subDelayMs || 0);
        })
        .catch(() => { /* a file we cannot read leaves the overlay silent rather than guessing */ });
      return;
    }
    // No element of our own behind this pick: find the wrapper the browser decoded from the container
    // and read its parsed cues with the standing offset added by hand.
    for (const tr of Array.from(this.video.textTracks)) {
      if (String(tr.id) === key || tr.language === key || tr.label === key) {
        this.cueWrapper = tr;
        try { tr.mode = 'hidden'; } catch (e) { /* not pairable */ }
        break;
      }
    }
  }

  /** One pass of the overlay, driven by the same half-second tick that reports position. */
  capsTick() {
    this.capsLayout();
    if (!this.cueId) { this.capsShow(''); return; }
    const posMs = (this.video.currentTime || 0) * 1000 + (this.baseMs || 0);
    let hit = null;
    if (this.cueList.length) {
      for (const q of this.cueList) {
        if (q.s > posMs) break;
        if (posMs < q.e) { hit = q.t; break; }
      }
    } else if (this.cueWrapper && this.cueWrapper.cues) {
      const delta = this.subDelayMs || 0;
      const list = this.cueWrapper.cues;
      for (let i = 0; i < list.length; i++) {
        const s = list[i].startTime * 1000 + delta;
        const e = list[i].endTime * 1000 + delta;
        if (s > posMs) break;
        if (posMs < e) { hit = String(list[i].text).replace(/<[^>]+>/g, '').trim(); break; }
      }
    }
    this.capsShow(hit || '');
  }

  capsShow(words) {
    if (words === this.cueShown) return;
    this.cueShown = words;
    const box = this.capsEl;
    if (!box) return;
    if (words) {
      box.textContent = words;
      box.classList.add('on');
    } else {
      box.classList.remove('on');
      box.textContent = '';
    }
  }

  /** Seats the overlay one breath above whatever the bottom chrome is holding right now — sheet
      included — and lets it sink to the film's own bottom edge once the controls hide. The climb is
      capped at two fifths of the screen: a caption halfway up would read as a banner. */
  capsLayout() {
    const box = this.capsEl;
    if (!box || !box.isConnected) return;
    let want = 14;
    const bar = document.querySelector('.ply-bottom');
    if (bar && !bar.classList.contains('hide')) {
      const r = bar.getBoundingClientRect();
      want = Math.max(14, Math.min(Math.round(window.innerHeight - r.top + 12),
        Math.round(window.innerHeight * 0.4)));
    }
    if (want !== this.capsBottomPx) {
      this.capsBottomPx = want;
      box.style.bottom = want + 'px';
    }
  }

  /** Subtitles the hub handed us as files (SRT or VTT over http) become real <track> elements. */
  addTextTracks(subs) {
    for (const s of subs) {
      const t = document.createElement('track');
      t.kind = 'subtitles';
      t.srclang = s.language || 'und';
      t.label = s.label || s.title || s.language || 'Subtitles';
      t.trackId = s.id;
      t.setAttribute('data-sub-id', String(s.id));
      setTrackMode(t, 'hidden');
      this.subEls.set(String(s.id), t);
      const src = s.src || '';
      const fmt = String(s.format || '').toLowerCase();
      // The element only speaks WebVTT. A subtitle file in any other spelling arrives as bytes we can
      // read ourselves, so fetch it once and hand the element the converted copy instead of a file the
      // parser would silently discard; until that lands the track simply has no src yet.
      if (/^https?:/.test(src) && fmt && fmt !== 'vtt' && fmt !== 'webvtt' && typeof fetch === 'function') {
        fetch(src).then((r) => r.text()).then((txt) => {
          // Keep the untouched bytes beside the converted copy: a standing offset applied while this
          // file was being read must not become the baseline the next press shifts against.
          const cache = this.subTextCache || (this.subTextCache = new Map());
          cache.set(String(s.id), txt);
          t.src = URL.createObjectURL(new Blob([shiftCueTimes(txt, this.subDelayMs || 0)], { type: 'text/vtt' }));
        }).catch(() => { t.src = src; });
      } else {
        t.src = src;
      }
      this.video.appendChild(t);
    }
  }

  /* Subtitle timing. Rips are often cut against a different edition than the one streaming, so the words
     land a second early or late, and no amount of reading fixes that — only moving them does. The tracks
     are native, so the offset is applied to the file instead of the renderer: the text is fetched once,
     every timestamp shifts, and the browser gets a fresh blob per track. Rendering stays the engine's;
     only the numbers move, which keeps captions pixel-identical to what the engine would have drawn. */
  setSubDelay(ms) {
    const next = Math.max(-10000, Math.min(10000, Math.round(Number(ms) || 0)));
    this.subDelayMs = next;
    // Only files we can fetch and rewrite move; captions the engine decoded itself keep their timing.
    for (const elx of this.subEls.values()) this.applySubDelay(elx);
    // The overlay parses in our own hands, so rebuild it from the held raw bytes; a caption decoded from
    // the container picks the offset up at render time inside capsTick instead.
    if (this.cueId) {
      const cache = this.subTextCache || (this.subTextCache = new Map());
      const raw = cache.get(this.cueId);
      if (raw != null) this.cueList = parseCues(raw, next);
      this.capsTick();
    }
    return this.subDelayMs;
  }

  /** One track element's delayed copy: fetch the file the first time, then rebuild the blob from cache. */
  applySubDelay(track) {
    // A caption track decoded out of the container has no address of its own — fetching an empty src
    // would fetch the page — so those keep the timing the file gave them until a copy with a real file
    // behind it is the one playing.
    if (!track.src) return;
    const id = subIdOfElement(track);
    const cache = this.subTextCache || (this.subTextCache = new Map());
    const known = cache.get(id);
    const build = (text) => {
      if (!track.isConnected) return;
      const shifted = shiftCueTimes(text, this.subDelayMs || 0);
      const url = URL.createObjectURL(new Blob([shifted], { type: 'text/vtt' }));
      const fresh = document.createElement('track');
      fresh.kind = 'subtitles';
      fresh.srclang = track.srclang;
      fresh.label = track.label;
      fresh.trackId = track.trackId;
      const carryId = subIdOfElement(track);
      if (carryId) fresh.setAttribute('data-sub-id', carryId);
      fresh.src = url;
      const mode = track.mode;
      if (track.parentNode) track.parentNode.removeChild(track);
      this.video.appendChild(fresh);
      setTrackMode(fresh, mode);
      if (carryId) this.subEls.set(carryId, fresh);
    };
    if (known) { build(known); return; }
    fetch(track.src)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((text) => { cache.set(id, text); build(text); })
      .catch(() => { /* a track we cannot read simply keeps its own timing */ });
  }

  // The volume surface for the overlay row. Unlike position these keys ride on the element itself, so
  // they exist here and nowhere else; the native backend deliberately does not grow them, which is how
  // the screen learns to hide the row instead of faking one.
  volume() {
    return { volume: this.video.volume, muted: this.video.muted };
  }

  setVolume(value) {
    this.video.volume = Math.min(1, Math.max(0, Number(value) || 0));
  }

  setMuted(on) {
    this.video.muted = !!on;
  }

  state() {
    const v = this.video;
    let buffered = 0;
    try {
      for (let i = 0; i < v.buffered.length; i++) buffered = Math.max(buffered, v.buffered.end(i));
    } catch (e) { /* ignore */ }
    const real = (sec) => Math.round((sec || 0) * 1000) + this.baseMs;
    // Duration ownership, in authority order. For an un-offset load the element's MEASURED duration wins
    // once metadata arrives: the catalogue stores runtime rounded to whole minutes (an "11 minute" film is
    // carried as 660000ms while the file actually runs 678.23s), and every scrub, digit jump and End key
    // multiplies a pixel ratio by that total - so a click on 70% of the bar landed at 68.1% of the film.
    // The hub number stays the pre-metadata estimate, and stays authoritative for offset (remux start)
    // loads, where the element's own timeline has no proven mapping onto absolute positions yet.
    const measured = Number.isFinite(v.duration) && v.duration > 0 ? real(v.duration) : 0;
    const out = {
      positionMs: real(v.currentTime),
      bufferedMs: real(buffered), // an absolute title position, same as the native backend reports
      durationMs: (this.baseMs === 0 && measured) || this.durationMs || measured,
      playing: !v.paused && !v.ended,
      buffering: v.seeking || v.readyState < 2,
      frameReady: !v.seeking && v.readyState >= 2,
      // Has THIS response drawn picture yet. The element keeps its old width across a re-open, so width
      // alone cannot tell a moving picture from a stale cover; this bit resets with every new seat.
      decoded: this.everDecoded,
      videoWidth: v.videoWidth, videoHeight: v.videoHeight,
    };
    // The dropped-frame tally for the Stats sheet: the element keeps its own count of frames it threw away,
    // which is the only honest measure of whether this machine or this network is losing the picture.
    try {
      const q = typeof v.getVideoPlaybackQuality === 'function' ? v.getVideoPlaybackQuality() : null;
      if (q) { out.droppedFrames = Number(q.droppedVideoFrames) || 0; out.totalFrames = Number(q.totalVideoFrames) || 0; }
    } catch (e) { /* engines without the API simply report nothing */ }
    // build 96 loop: one bit the cold-swarm restart needs — has this element EVER drawn picture. Kept on
    // the backend because only the backend sees the element; the controller reads it at give-up time.
    if (out.frameReady && out.videoWidth > 0) this.framesShown = true;
    // The far end of the seekable range is how far behind the live edge a viewer can be told about. A
    // remuxed live stream only exposes the fragments already produced, so callers must treat this as an
    // approximation; a plain file reports no range at all. Sent only when it says something, leaving the
    // payload byte-identical to before for everyone else.
    try {
      if (v.seekable && v.seekable.length) {
        const end = real(v.seekable.end(v.seekable.length - 1));
        if (end > 0) out.seekableEndMs = end;
      }
    } catch (e) { /* ignore */ }
    return out;
  }

  dispose({ keepStream = false } = {}) {
    clearInterval(this.tick);
    /* build 96 loop: a parked film — one riding in the system's picture-in-picture window while the page
       goes back to browsing — keeps its address, its buffer and its clock inside the element. Everything
       else about disposal still happens; only the parts that would pull the stream out of the element are
       held back, so the next screen can adopt the very nodes instead of building new ones. */
    if (keepStream) return;
    this.stop();
    if (this.div.parentNode) this.div.parentNode.removeChild(this.div);
  }
}

/** The stable name of a subtitle track element. A property we set ourselves survives until the page
    swaps sources and hands us fresh element objects, so the identity travels in an attribute instead:
    attributes live on the markup and outlive every wrapper the browser builds around it. */
function subIdOfElement(t) {
  const attr = t && typeof t.getAttribute === 'function' ? t.getAttribute('data-sub-id') : null;
  if (attr != null && attr !== '') return attr;
  return t && t.trackId != null ? String(t.trackId) : '';
}

/** Puts a subtitle track into a mode on both sides of its body. A <track> element built at runtime
    keeps its own idea of the mode until the browser pairs it with the cue track handed out by
    video.textTracks, and a cue list only wakes up when the pair agrees — so writes go to the element
    and to its track, in that order, and neither side is trusted to follow the other. */
function setTrackMode(elx, mode) {
  if (!elx) return;
  try { elx.mode = mode; } catch (e) { /* detached element */ }
  const tr = elx.track;
  if (tr && tr.mode !== mode) {
    try { tr.mode = mode; } catch (e) { /* track not paired yet */ }
  }
}

/** Reads one timestamp field of a cue line into milliseconds, shifted by `delta`. The optional leading
    hours group is why this parses groups instead of one fixed pattern: SubRip files omit hours where
    WebVTT carries them. */
function cueTimeMs(field, delta) {
  const m = /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/.exec(String(field || ''));
  if (!m) return 0;
  const frac = Number(m[4]) * Math.pow(10, 3 - m[4].length);
  const was = (Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + frac;
  return Math.max(0, Math.round(was + (Number(delta) || 0)));
}

/** Turns an SRT or WebVTT body into plain cue objects for our own renderer. Blocks are separated by
    blank lines; the timing line is the first one carrying an arrow; everything after it until the next
    blank line is the words. Markup the engine would have styled is stripped: the overlay sets its own
    type, so a bold tag inside a rip must not arrive as visible characters. */
export function parseCues(text, delta) {
  const out = [];
  const blocks = String(text || '').replace(/\r/g, '').split(/\n\s*\n/);
  for (const blk of blocks) {
    const lines = blk.split('\n');
    let at = 0;
    while (at < lines.length && !lines[at].includes('-->')) at++;
    if (at >= lines.length) continue;
    const halves = lines[at].split('-->');
    const s = cueTimeMs(halves[0], delta);
    const e = cueTimeMs(halves[1], delta);
    const words = lines.slice(at + 1).join('\n').replace(/<[^>]+>/g, '').trim();
    if (words && e > s) out.push({ s, e, t: words });
  }
  out.sort((a, b) => a.s - b.s);
  return out;
}

/* Shifts every cue timestamp in an SRT or VTT body by `delta` ms. Both dialects spell a timestamp as
   hours:minutes:seconds plus a fraction — WebVTT with a dot, SubRip with a comma — so one pattern covers
   both and keeps whichever separator the file used. An SRT body also gains the header WebVTT parsers
   expect, because from here on every copy we hand the element is VTT. Times clamp at zero: a negative
   first cue would render nothing anyway. */
export function shiftCueTimes(text, delta) {
  if (!delta) return text;
  let out = text.replace(/^(\d{1,2}):(\d{2}):(\d{2})([.,])(\d{1,3})/gm, (m, h, mi, s, sep, frac) => {
    const was = (Number(h) * 3600 + Number(mi) * 60 + Number(s)) * 1000
      + Math.round(Number(frac) * Math.pow(10, 3 - frac.length));
    const clamped = Math.max(0, was + delta);
    const hh = String(Math.floor(clamped / 3600000)).padStart(2, '0');
    const mm = String(Math.floor(clamped / 60000) % 60).padStart(2, '0');
    const ss = String(Math.floor(clamped / 1000) % 60).padStart(2, '0');
    const rest = String(clamped % 1000).padStart(3, '0');
    return `${hh}:${mm}:${ss}.${rest}`;
  });
  if (!/^WEBVTT/m.test(out)) out = `WEBVTT\n\n${out.replace(/^\uFEFF/, '')}`;
  return out;
}

/* -------------------------------------------------------------- controller */

export function backendAvailable() { return !!shell(); }
export function backendName() { return shell() ? 'native' : 'video'; }

export function createPlayer() {
  const bus = emitter();
  const backend = shell() ? new NativeBackend(gate) : new VideoBackend(gate);

  /**
   * Every event from either backend passes through here on its way to the screen. Most of the time this is a
   * door that only opens; once in a while it declines to believe what it was told. A player cannot tell the
   * difference between a film that finished and a stream whose source stopped answering - both arrive as a
   * closed connection - so when a copy claims it is over minutes before the length we measured for it, this
   * treats that as a stall and sends it to the same self-heal the clock uses. The viewer should never be
   * handed back to the row they came from because a peer went quiet.
   */
  function gate(name, data) {
    if (disposed) return;
    // Waiting for a tap is not a stream stall. The watchdog starts again when the viewer presses Play.
    if (name === 'error' && data?.code === 'autoplay') wanted = false;
    // Decode or transport failures can be a property of the copy. Try the hub's next copy at the
    // current playhead before interrupting the viewer with a source picker.
    // A probe that met no media is the hub not being ready, not the copy refusing: the retry owed to
    // the viewer asks the hub the same question again instead of re-attaching a stale address.
    if (name === 'error' && data && data.renegotiate === true) needRenegotiate = true;
    if (name === 'error' && !swapping && wanted && backend.name === 'video'
        && ['2', '3', '4', 'warming', 'non-media'].includes(data.code) && canSwitchAutomatically()) {
      automaticSwitches++;
      void c.giveUpOnCurrent();
      return;
    }
    if (name === 'ended' && !swapping && !c.ended) {
      const st = backend.state();
      const dur = Number((data && data.durationMs) || st.durationMs || (c.target && c.target.durationMs) || 0);
      const pos = Number((data && data.positionMs) || st.positionMs || 0);
      if (prematureEnd({ positionMs: pos, durationMs: dur })) {
        bus.emit('truncated', { positionMs: pos, durationMs: dur });
        if (stall) stall.force();
        return;
      }
    }
    if (name === 'position' && pendingPosition != null) {
      if (seekIssued && data?.frameReady !== false && Math.abs((data?.positionMs ?? -Infinity) - pendingPosition) < 1500) pendingPosition = null;
      else data = { ...data, positionMs: pendingPosition };
    }
    /* An element refusal carries no census of its own, so a card drawn from one reads as if the hub only
       ever offered this copy. The chosen copy remembers every verdict the hub gave while ranking; handing
       those along lets the same honest census ride under an element failure too. */
    if (name === 'error' && data && !data.tried) {
      const v = (c.target && Array.isArray(c.target.tried)) ? c.target.tried : [];
      if (v.length) data = { ...data, tried: v };
    }
    bus.emit(name, data);
  }

  let stallWatch = null;
  // Whether someone is asking to watch this. The backends answer that question in different words - a browser
  // element stays unpaused while it waits for bytes, the TV player says it is not playing at all during a
  // buffer - so the controller keeps its own answer instead of trusting either one.
  let wanted = true;
  let starving = false;
  // True while the hub is choosing a copy. An "ended" that arrives in this window belongs to the copy we are
  // leaving, not the one arriving, and healing it would reload the wrong thing.
  let swapping = false;
  // Set when a backend probe meets a body that is not media: the retry owed to the viewer re-asks the
  // hub instead of re-attaching the address that already proved useless once.
  let needRenegotiate = false;
  let disposed = false;
  let requestVersion = 0;
  let automaticSwitches = 0;
  let stall = null;
  const copyKey = (source) => String(source?.id ?? source?.label ?? '');
  function canSwitchAutomatically() {
    if (c.pinned || automaticSwitches >= 3 || c.target?.live || c.session?.type === 'channel') return false;
    return [c.target?.nextSource, ...c.sources].some((source) => {
      const key = copyKey(source);
      return key && !c.tried.includes(key) && !source.unsupported && source.status !== 'down';
    });
  }

  /* A seek the current response cannot land on. A proxied copy reports one seekable position; writing
     `currentTime` there snaps the picture back and leaves the cover up. The way out is the hub: ask it
     to re-open the copy it already chose, started at the position the viewer aimed at. A drag queues
     one re-open on a trailing timer, and a newer drag supersedes the one in flight - the same guard
     `loadVersion` gives a stale stream. */
  let pendingPosition = null;
  let seekIssued = false;
  let relaunchTimer = null;
  let relaunchGen = 0;
  // The standing subtitle offset in milliseconds; see the controller's subDelayMs member for why it
  // cannot live on the object itself.
  let subDelayStore = 0;

  async function relaunchAt(gen, ms) {
    if (disposed || gen !== relaunchGen || !c.session) return;
    const wasPlaying = wanted;
    const picked = c.target && c.target.picked;
    // The same copy, named by its label the way the hub matches it. Audio and subtitle picks are left
    // to _negotiate's defaults so whatever the viewer is hearing now carries over.
    const target = await c._negotiate(api.switchSource, Object.assign({}, c.session, {
      source: picked ? { id: picked.id, label: picked.label, provider: picked.provider } : null,
      positionMs: ms, reprobe: false, seekUnindexed: true,
    }));
    if (gen !== relaunchGen || !target) return;
    // The re-opened stream starts playing on arrival; honour the intent the viewer had before aiming.
    if (!wasPlaying) { wanted = false; backend.pause(); }
    bus.emit('position', Object.assign(c.state(), { positionMs: ms }));
  }

  const c = {
    backend: backend.name,
    container: backend.container,
    nativeHls: backend.nativeHls === true,
    target: null,
    audioTracks: [],
    textTracks: [],
    selectedAudio: null,
    selectedSub: null,
    audioMix: null,
    rate: 1,
    tried: [],
    sources: [],
    failed: [],           // copies that stalled on this title, so the quality menu can say so plainly
    session: null,          // {identity, profile, type, season, episode, title}
    ended: false,
    /* The hub's last report about this copy's bytes, kept by noteStream. It has to be a plain property:
       `c` below is the very object createPlayer returns, so an accessor named `stream` sits on top of the
       writes in start() and noteStream(), and a strict-mode module refuses an assignment to a getter with
       no setter. Readers still ask for `player.stream`; nothing about what they get changes. */
    stream: null,

    on: bus.on,

    /* The raw event door, beside the filtered one. Backends arrive through `gate`, which may answer a
       refusal itself instead of forwarding it; evidence scripts and tests need the unfiltered door to raise
       an event exactly as shaped, so a screen's reaction to a refusal can be proven without coaxing a real
       stream into misbehaving. Product code should still read events, not invent them. */
    emit: (name, data) => bus.emit(name, data),

    /* ---- negotiation: the hub picks (or re-picks) a copy for this backend ---- */

    async start(spec) {
      wanted = true;
      const startVersion = ++requestVersion;
      ++relaunchGen;
      clearTimeout(relaunchTimer);
      relaunchTimer = null;
      needRenegotiate = false;
      swapping = true;
      c.target = null;
      c.session = null;
      pendingPosition = spec.positionMs ?? 0;
      seekIssued = false;
      // A hand-off that forgot to spell the type must still resume: only feeds truly have nothing to
      // resume to, and every film-shaped title arrives here through routes that may carry no type at all.
      const kindOf = String(spec.type || '').toLowerCase();
      if (spec.positionMs == null && spec.profile && kindOf !== 'channel' && kindOf !== 'live') {
        const saved = await api.savedProgress(spec.profile, spec.identity).catch(() => null);
        if (disposed || startVersion !== requestVersion) return null;
        const progress = saved?.progress;
        if (progress?.positionMs > 0 && (spec.type !== 'series' ||
            (Number(spec.season) === Number(progress.episode?.season) &&
             Number(spec.episode) === Number(progress.episode?.episode)))) {
          spec = { ...spec, positionMs: progress.positionMs };
        }
      }
      // A new title or episode with no matching saved progress starts at its own origin.
      spec = { ...spec, positionMs: spec.positionMs ?? 0 };
      c.session = spec;
      pendingPosition = spec.positionMs;
      seekIssued = false;
      c.tried = [];
      c.failed = [];
      automaticSwitches = 0;
      c.pinned = false;
      c.sources = [];
      c.stream = null;
      return c._negotiate(api.play, spec);
    },

    /**
     * "This copy is buffering — give me another one", or "give me that one instead".
     * `source` is the copy from the hub's own list (id + label + provider: the hub matches a copy by its
     * label, so all three go back); `null` means let the hub rank them again.
     */
    async switchTo({ source = null, exclude = c.tried, reprobe } = {}) {
      if (!c.session) return null;
      return c._negotiate(api.switchSource, Object.assign({}, c.session, {
        source: source ? { id: source.id, label: source.label, provider: source.provider } : null,
        followPlayhead: true,
        exclude,
        positionMs: c.target ? c.state().positionMs : c.session.positionMs,
        audio: null,
        sub: null,
        reprobe,
      }));
    },

    async _negotiate(fn, spec) {
      const version = ++requestVersion;
      const isCurrent = () => !disposed && version === requestVersion;
      const body = {
        identity: spec.identity,
        profile: spec.profile,
        type: spec.type,
        season: spec.season,
        episode: spec.episode,
        exclude: spec.exclude,
        source: spec.source ? { id: spec.source.id, label: spec.source.label, provider: spec.source.provider } : spec.source || null,
        // The one field that says which container this client can play.
        container: backend.container,
        ...(!spec.source && !c.pinned && ['movie', 'series'].includes(spec.type) ? { quality: 'auto' } : {}),
        ...(c.nativeHls ? { nativeHls: true } : {}),
        // ...and which codecs inside any container it can decode. A capability, not a preference.
        codecs: typeof backend.codecs === 'function' ? backend.codecs() : [],
        audio: spec.audio === undefined ? c.selectedAudio : spec.audio,
        sub: spec.sub !== undefined ? spec.sub : c.selectedSub || undefined,
        // Keep the donor decision across a source switch or a track re-negotiation. Sending the mix
        // object is what makes the hub find the same language again rather than starting from scratch.
        audioMix: spec.audioMix !== undefined ? spec.audioMix : (c.audioMix || undefined),
        positionMs: spec.positionMs ?? c.state().positionMs,
        reprobe: spec.reprobe,
        seekUnindexed: spec.seekUnindexed,
      };
      for (const k of ['exclude', 'audio', 'sub', 'type', 'season', 'episode', 'source', 'audioMix']) {
        if (body[k] === undefined || body[k] === null || body[k] === '') delete body[k];
      }
      swapping = true;
      bus.emit('negotiating', { identity: spec.identity });
      let target = null;
      // Keep the original Play pending while the hub is warming a source. Its retry hint already
      // accounts for the reader's progress, so the browser can ask again as soon as it is ready.
      // Fourteen asks match the TV's budget: measured on the live hub (2026-12-09), a cold copy kept
      // answering "warming" for over ninety seconds, and seven asks surfaced the error card while the
      // hub was still working. Only a warming answer consumes an ask — a terminal refusal breaks out
      // at once, unchanged.
      const PREPARE_TRIES = 14;
      // Backoff seeded from the hub's own hint and doubled to an eight-second ceiling: measured on the
      // live hub, a cold copy kept answering "warming" for over ninety seconds, and a fixed four-second
      // cap spent all fourteen asks inside fifty-two of them while the hub was still working. The loop
      // is entered per press, so every new press starts from the seed again — the backoff never outlives
      // the answer that earned it.
      let backoffMs = 0;
      const startedAt = Date.now();
      for (let attempt = 0; attempt < PREPARE_TRIES; attempt++) {
        try {
          target = await fn(body);
          if (!isCurrent()) return null;
          break;
        } catch (e) {
          if (!isCurrent()) return null;
          const waiting = e.body?.warming === true || (e.status === 503 && e.body?.warming !== false
            && (!e.body?.error || /prepar|^warming$/i.test(e.body.error)));
          if (waiting && !c.pinned && !spec.source && Array.isArray(e.body?.alternatives)) {
            c.setSources(e.body.alternatives);
            const refused = copyKey(e.body.picked);
            if (refused && Date.now() - startedAt >= 6000 && !c.tried.includes(refused)) {
              c.tried.push(refused);
              if (canSwitchAutomatically()) {
                automaticSwitches++;
                c.failed.push(refused);
                return c.switchTo({ exclude: c.tried.slice(), reprobe: false });
              }
            }
          }
          if (waiting && attempt < PREPARE_TRIES - 1) {
            const hint = Number(e.body?.retryAfterMs);
            const seeded = Number.isFinite(hint) && hint > 0 ? Math.max(500, Math.min(8000, hint)) : 1500;
            if (!backoffMs) backoffMs = seeded;
            const wait = backoffMs;
            backoffMs = Math.min(8000, backoffMs * 2);
            // build 96 loop: the waiting screen deserves the hub's own words, not a bare spinner — the
            // detail sentence says WHO is slow (swarm vs host), copies counts the fallback pool.
            // build 96 loop: while one copy warms, the hub already names the copies it has NOT tried.
            // Stremio lets a viewer hop between streams mid-spin; here the same move becomes three chips
            // over the spinner instead of a secret menu behind the Quality sheet.
            c.warmingAlts = Array.isArray(e.body && e.body.alternatives) ? e.body.alternatives.slice(0, 3) : [];
            bus.emit('preparing', {
              attempt: attempt + 1, retryAfterMs: wait,
              reason: e.body && e.body.error,
              detail: e.body && e.body.detail,
              copies: Array.isArray(e.body && e.body.copies) ? e.body.copies.length : 0,
              alts: c.warmingAlts.map((a) => ({ id: a && a.id, label: a && a.label })),
            });
            await new Promise((r) => setTimeout(r, wait));
            if (!isCurrent()) return null;
            continue;
          }
          swapping = false;
          const tried = (e.body && e.body.tried) || [];
          // A profile shelf refusal is not a broken stream: the hub says the title sits below this
          // profile's own ceiling. Say that, with the numbers, instead of a bare "Forbidden".
          const hiddenByShelf = e.status === 403 && e.body && e.body.droppedByRule === true;
          // build 96 loop, parity with the TV app: a resume press whose window never warmed gets one
          // honest restart from zero instead of a card the viewer cannot act on. The saved spot stays
          // protected by the progress guard below until the playhead passes it again.
          const aimedMs = Number(spec.positionMs) || 0;
          if (aimedMs > 30_000 && !backend.framesShown && !c.resumeFallbackDone) {
            c.resumeFallbackDone = true;
            c.resumeAimedMs = aimedMs;
            const mins = Math.round(aimedMs / 60000);
            bus.emit('note', {
              text: `The swarm has not reached ${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, '0')} yet — starting from the beginning; your spot stays saved.`,
            });
            return c._negotiate(fn, Object.assign({}, spec, { positionMs: 0 }));
          }
          bus.emit('error', {
            code: String(e.status || 'net'),
            // The hub's own words when it has a copy but cannot serve it yet. A title that is still being
            // fetched from peers is not a broken file, and the screen has to be able to tell those apart.
            message: hiddenByShelf
              ? `Hidden on this profile: its shelf stops at tier ${e.body.tier == null ? '?' : e.body.tier}, and this title asks for ${e.body.minAge == null ? '?' : e.body.minAge}+. Open an adult profile, or raise this profile's shelf in Manage.`
              : (e.body && e.body.error) || e.message || 'The hub could not answer',
            // Round 58: which sources were quiet while this press failed. A refusal without that census
            // reads as "the app is broken"; with it, the card names the carriers that went dark.
            carriersNote: (e.body && e.body.carriersNote) || '',
            // The hub's sentence for why the press found nothing travels with the refusal too, so the
            // blocking card can show one explained outage instead of a pile of dead ends.
            detail: (e.body && e.body.detail) || '',
            tried,
            waiting,
          });
          return null;
        }
      }
      if (!target || !target.url || (target.allExcluded && !spec.source)) {
        /* Round 107: an exclusion list is a memory of failure, not a verdict of death. A single-host title
           whose one copy flaps used to end here - every copy excluded, no seat left to hop to, a card the
           viewer cannot act on - even though the host was very likely streaming again thirty seconds on.
           Hand the whole pool back exactly once per playback: say so in plain words, give recovering hosts
           six seconds to answer the probe again, then ask for everything. When nothing answers twice, the
           honest card below stands. */
        if (!spec._forgiven && Array.isArray(spec.exclude) && spec.exclude.length && !c.forgiven) {
          c.forgiven = true;
          bus.emit('note', {
            text: 'Every copy we know of just failed - asking all of them again, in case one recovered.',
          });
          await new Promise((r) => setTimeout(r, 6000));
          if (!isCurrent()) return null;
          return c._negotiate(fn, Object.assign({}, spec, { exclude: [], _forgiven: true }));
        }
        swapping = false;
        bus.emit('error', {
          code: 'no-source',
          message: spec.exclude?.length ? 'No other playable copy is available'
            : 'No playable copy is available',
          tried: (target && target.tried) || [],
        });
        return null;
      }
      /* A copy this browser has already told us it cannot draw is not a seat worth taking. Measured: an
         H.265 copy answered the play with 200 and a buffer address, the element refused it with code 4
         without reaching one frame, and the viewer got a failure card for a file the hub could have
         swapped. Hand the exclusion back once and let the hub rank again; when nothing else exists the
         copy is kept and the status line says plainly that only the TV app draws it. */
      const pickedCodec = target.videoCodec || (target.picked && target.picked.videoCodec) || null;
      if (!spec._codecSkipped && backend.name === 'video' && !(target.remux && target.remux.transcode)
          && pickedCodec && !canPlayVideo(pickedCodec)) {
        const ex = Array.isArray(spec.exclude) ? spec.exclude.slice() : [];
        const sk = copyKey(target.picked);
        if (sk && !ex.includes(sk)) ex.push(sk);
        return c._negotiate(fn, Object.assign({}, spec, { exclude: ex, _codecSkipped: true }));
      }

      c.target = target;
      // A seated copy ends the forgive chain: the next failure of THIS playback earns its own re-ask.
      c.forgiven = false;
      // Round 109: when the hub says the seated copy lives on a host that keeps refusing bytes, say so
      // here in the status line - a stall about to happen is more forgivable than one that just did.
      if (target.strain && target.strain.host) {
        bus.emit('note', {
          text: `The copy we seated lives on ${target.strain.host}, which has refused bytes ${target.strain.fails} times in a row - expect stalls; Quality lists the others.`,
        });
      }
      if (target.alternatives || target.sources) c.setSources(target.alternatives || target.sources);
      const pickedKey = copyKey(target.picked);
      if (pickedKey && !c.tried.includes(pickedKey)) c.tried.push(pickedKey);

      // The hub echoes the tracks it found in the file. Older builds do not, and then we say so honestly
      // rather than showing an empty menu.
      const a = normAudio(target.audioTracks);
      const t = normText(target.subtitleTracks);
      c.audioTracks = a;
      c.textTracks = t;
      c.selectedAudio = target.selectedAudio || null;
      c.selectedSub = target.selectedSub || null;
      // A mixed answer has one output audio track (the donor). If this copy has no donor, clear the mix
      // so a later re-negotiation does not ask for the old language.
      c.audioMix = target.audioMix || null;
      bus.emit('tracks', { audio: c.audioTracks, text: c.textTracks, from: 'hub' });

      // build 96 loop: when the hub itself restarted this press from zero (a cold resume window nobody
      // could warm), pointing the element at the old spot asks for bytes no stream promised to send —
      // the stall looked like a broken player. Start at the top, say why once, and let the saved spot
      // live on in progress until the viewer passes it again.
      const fellBackToZero = Number(target.resumedFromZero) > 0;
      if (fellBackToZero && !c.fallbackSpoken) {
        c.fallbackSpoken = true;
        bus.emit('note', { text: 'The swarm had not reached your spot yet - starting from the beginning.' });
      }
      // build 96 loop: remembered copies get one honest sentence on the status line, once per press.
      if (target.staleCopies && !c.staleSpoken) {
        c.staleSpoken = true;
        bus.emit('note', { text: target.note || 'Playing remembered copies - the addon carrying them is not answering.' });
      }
      const pos = fellBackToZero ? 0
        : (spec.followPlayhead && pendingPosition == null
          ? Math.max(body.positionMs || 0, backend.state().positionMs || 0) : body.positionMs || 0);
      pendingPosition = pos > 0 ? pos : null;
      seekIssued = false;
      const subsForBackend = (c.hubSubs || []).filter((s) => s.src).map((s) => ({
        url: s.src, language: s.language, label: s.label, id: s.id,
      }));
      backend.load(target, {
        positionMs: pos, playWhenReady: wanted,
        title: target.title || spec.title || '',
        type: spec.type || 'movie',
        season: spec.season, episode: spec.episode,
        audio: c.selectedAudio, sub: c.selectedSub,
        subs: subsForBackend,
      });
      seekIssued = true;
      if (c.rate !== 1) backend.setRate(c.rate);
      swapping = false;
      bus.emit('target', target);
      return target;
    },

    /* ---- the control surface ---- */

    play() { terminalError = false; wanted = true; if (!c.ended) backend.play(); },
    pause() { wanted = false; backend.pause(); },
    /** Re-ask for the copy we already chose, at the point we reached. For a cold copy, not a new one. */
    retry() {
      // No copy was ever handed over — the hub had nothing ready to stream yet. There is no player to
      // restart here; the only honest meaning of *try again* is to ask the hub the same question again,
      // and asking is cheap because the hub keeps working on that torrent in the background meanwhile.
      if (!c.target && c.session) { void c._negotiate(api.play, c.session); return; }
      // The element met a body that was not media: the address went stale while the probe judged it, so
      // the retry asks the hub afresh — re-attaching the same address meets the same body.
      if (needRenegotiate && c.session) {
        needRenegotiate = false;
        bus.emit('retrying', {});
        void c._negotiate(api.play, { ...c.session, positionMs: c.state().positionMs });
        return;
      }
      if (backend.retry) backend.retry(c.state().positionMs);
      else if (c.target) backend.load(c.target, { positionMs: c.state().positionMs });
      // The screen owns its own failure card; it clears when the re-ask starts producing anything.
      bus.emit('retrying', {});
    },
    toggle() {
      const st = c.state();
      if (st.playing) c.pause(); else c.play();
      bus.emit('position', st);
    },
    seek(ms) {
      const at = Math.max(0, Math.round(ms));
      const generation = ++relaunchGen;
      ++requestVersion;
      swapping = false;
      clearTimeout(relaunchTimer);
      pendingPosition = at;
      stall.reset();
      seekIssued = false;
      bus.emit('position', c.state());
      // A stream that can land there is moved directly. One that cannot - a proxied copy reporting a
      // single seekable position - is re-opened by the hub at that point instead of being handed a
      // `currentTime` write it would silently refuse.
      if (backend.name === 'video' && !c.target && c.session) {
        c.session = { ...c.session, positionMs: at };
        relaunchTimer = setTimeout(() => {
          if (!disposed && generation === relaunchGen) void c._negotiate(api.play, c.session);
        }, 100);
        return;
      }
      if (backend.name !== 'video' || backend.canLandHere(at)) {
        backend.seek(at);
        seekIssued = true;
        bus.emit('position', Object.assign(c.state(), { positionMs: at }));
        return;
      }
      relaunchTimer = setTimeout(() => {
        relaunchTimer = null;
        void relaunchAt(generation, at);
      }, 100);
    },
    seekBy(deltaMs) {
      const st = c.state();
      const to = Math.max(0, Math.min(st.durationMs || Infinity, st.positionMs + deltaMs));
      c.seek(to);
    },
    setSpeed(x) { c.rate = x; backend.setRate(x); bus.emit('speed', x); },
    // Volume. The native shell's merge() copies only a fixed set of fields, so unless the live backend
    // implements these the screen receives null and hides the row rather than pretending to control it.
    volume() {
      return typeof backend.volume === 'function' ? backend.volume() : null;
    },
    setVolume(value) {
      if (typeof backend.setVolume !== 'function') return null;
      backend.setVolume(value);
      const now = typeof backend.volume === 'function' ? backend.volume() : null;
      bus.emit('volume', now);
      return now;
    },
    setMuted(on) {
      if (typeof backend.setMuted !== 'function') return null;
      backend.setMuted(on);
      const now = typeof backend.volume === 'function' ? backend.volume() : null;
      bus.emit('volume', now);
      return now;
    },
    setAudio(id) {
      const language = c.audioTracks.find((track) => track.id === id)?.language;
      const ok = backend.setAudio(id, language);
      c.selectedAudio = id;
      if (!ok && backend.name === 'video') {
        // The browser cannot switch this file's audio, so the hub re-opens the copy with the track chosen.
        return c._negotiate(api.switchSource, Object.assign({}, c.session, {
          source: c.target?.picked, audio: id, positionMs: c.state().positionMs,
        }));
      }
      bus.emit('audio', id);
      return Promise.resolve(c.target);
    },
    setSub(id) {
      const use = id === 'off' ? null : id;
      const ok = backend.setSub(use);
      c.selectedSub = use;
      // A pick the overlay already answered from a container-decoded track needs no second trip to the
      // hub; only ids neither registry nor textTracks know are worth asking the hub to re-open for.
      if (!ok && use && backend.name === 'video' && !backend.cueWrapper) {
        return c._negotiate(api.switchSource, Object.assign({}, c.session, { sub: use, positionMs: c.state().positionMs }));
      }
      bus.emit('sub', use);
      return Promise.resolve(c.target);
    },
    /** 'auto' lets the hub rank every copy again; anything else names one copy from its own list. */
    setQuality(sourceIdOrAuto) {
      if (sourceIdOrAuto === 'auto' || !sourceIdOrAuto) {
        c.pinned = false;
        automaticSwitches = 0;
        return c.switchTo({ exclude: c.failed, reprobe: false });
      }
      const src = (c.sources || []).find((s) => String(s.id) === String(sourceIdOrAuto));
      if (!src) return Promise.reject(new Error('unknown source ' + sourceIdOrAuto));
      c.pinned = true;
      return c.switchTo({ source: src, reprobe: false, exclude: c.tried.filter((x) => x !== src.id && x !== src.label) });
    },

    /** A warming answer names copies the hub has not tried; a chip press asks for exactly one of them. */
    pickWarmingSource(sourceIdOrLabel) {
      const list = Array.isArray(c.warmingAlts) ? c.warmingAlts : [];
      const src = list.find((s) => String(s && s.id) === String(sourceIdOrLabel))
        || list.find((s) => s && s.label === sourceIdOrLabel);
      if (!src) return Promise.resolve(null);
      return c.switchTo({ source: src, reprobe: false });
    },

    /** Subtitle files from /app/v1/subs, fetched and converted for the browser path. */
    useHubSubs(list) {
      // Providers spell the language `lang` and the address `url`; the track builder wants one shape.
      c.hubSubs = (list || []).map((s) => Object.assign({}, s, {
        src: s.src || s.url || '',
        language: s.language || s.lang || '',
        label: s.label || s.title || '',
      })).filter((s) => s.src);
      if (backend.name === 'video' && typeof backend.addTextTracks === 'function') {
        // A second answer for the same title would stack a whole second family of elements on top of
        // the first; the sheet lists one copy of each file, so the stage must too.
        for (const stale of Array.from(backend.video.querySelectorAll('track[data-sub-id]'))) {
          stale.parentNode.removeChild(stale);
        }
        backend.addTextTracks(c.hubSubs);
        // A switched copy brings fresh track elements with untouched files: the standing offset belongs
        // on them too, or the captions would jump back to the rip's own timing mid-film.
        if (backend.subDelayMs) {
          for (const elx of backend.subEls.values()) backend.applySubDelay(elx);
        }
        bus.emit('tracks', { audio: c.audioTracks, text: c.textTracks.concat(c.hubSubs), from: 'addon' });
      }
    },

    /** A copy the hub offered that already proved itself unreliable on this title. */
    isFailed(src) {
      if (!src) return false;
      return (src.id != null && c.failed.includes(String(src.id)))
        || (!!src.label && c.failed.includes(src.label));
    },

    /** The viewer chose to stay with a copy that stalled: it earns another reload later. */
    keepWatching() { if (stall) stall.forgive(); },

    /**
     * What the hub said about the bytes behind this copy, on the last progress report: the rate the swarm
     * is really delivering against the bitrate the file needs, how much picture is sitting in the hub's
     * RAM in front of the screen, and whether the hub has already watched this copy starve. The controller
     * holds it so the one silent heal can spend itself on a different copy rather than reloading the one
     * that is provably too slow.
     */
    noteStream(stream) {
      c.stream = stream && typeof stream === 'object' ? stream : null;
      return c.stream;
    },
    /** Whether the box serving this film says this copy cannot carry it. */
    copyTooSlow() {
      const st = c.stream;
      if (!st) return false;
      if (st.starved) return true;
      const got = Number(st.mbps);
      const need = Number(st.needMbps);
      return Number.isFinite(got) && Number.isFinite(need) && need > 0 && got < need;
    },

    /** The viewer gave up on the current copy. Remember it, then ask for one of the others. */
    giveUpOnCurrent() {
      const p = (c.target && c.target.picked) || {};
      const key = copyKey(p);
      if (key && !c.failed.includes(key)) c.failed.push(key);
      return c.switchTo({ exclude: c.tried.slice(), reprobe: false });
    },

    state() {
      const state = backend.state();
      /* The backend freezes its length at attach time, and an attach that outran the meta fetch keeps a
         zero forever while the element reports nothing until metadata lands - a bar reading "Live" over a
         film that merely has not measured itself yet. The chosen copy's own runtime stands in meanwhile. */
      let base = state;
      if (!Number(base.durationMs)) {
        const d = Number(c.target && c.target.durationMs);
        if (d > 0) base = { ...base, durationMs: d };
      }
      // While a resume or seek sits pending the projected position is the TARGET, not the element clock;
      // say so on the state itself so screens can tell "waiting to be picked up" from "already there".
      return pendingPosition == null ? { ...base, resumePending: false }
        : { ...base, positionMs: pendingPosition, resumePending: true };
    },
    /* A diagnostic window in the same spirit as the screen's beacon: whether the automatic copy-switch
       budget was spent decides whether a "this copy would not play" card means we exhausted the answer
       set or gave up on the first refusal, and that distinction is invisible from outside the closure. */
    debug() {
      return { switches: automaticSwitches, wanted, swapping };
    },
    tracks() {
      return {
        audio: c.audioTracks,
        text: c.textTracks.concat((c.hubSubs || []).map((s) => ({
          id: s.id, language: s.language || s.lang || '', title: s.label || s.title || '', url: s.url, kind: 'addon',
        }))),
      };
    },
    setSources(list) { c.sources = Array.isArray(list) ? list : []; },

    /** Adaptive-only: cap the shell's ladder. A progressive copy is changed with setQuality(id) instead. */
    capAdaptive(height) { return typeof backend.setQuality === 'function' ? backend.setQuality(height) : false; },
    /** Tell the native caption renderer how tall our control bar currently is. */
    subMargin(px) { return typeof backend.setSubMargin === 'function' ? backend.setSubMargin(px) : false; },
    /* Subtitle timing lives on the controller so the sheet can read it back without touching the backend:
       the native renderer keeps its own caption clock and simply reports the number we already hold.
       The number lives beside the controller, not on it: a getter reading its own property through the
       object would call itself forever. */
    get subDelayMs() { return subDelayStore; },
    setSubDelay(ms) {
      const v = typeof backend.setSubDelay === 'function' ? backend.setSubDelay(ms) : Math.round(Number(ms) || 0);
      subDelayStore = v;
      return v;
    },

    stop() {
      c.ended = false;
      requestVersion++;
      if (relaunchTimer) { clearTimeout(relaunchTimer); relaunchTimer = null; }
      backend.stop();
    },
    dispose(opts) {
      disposed = true;
      if (relaunchTimer) { clearTimeout(relaunchTimer); relaunchTimer = null; }
      if (stallWatch) clearInterval(stallWatch);
      stallWatch = null;
      // keepStream belongs to the picture-in-picture park: the controller lets go of its screen, but the
      // element keeps carrying the film for the floating window (see js/screens/player.js).
      const keepStream = !!(opts && opts.keepStream);
      if (!keepStream) backend.stop();
      if (backend.dispose) backend.dispose(opts);
    },
  };

  bus.on('ended', () => { c.ended = true; });

  /* ------------------------------------------------------------- self-heal

     The rule itself lives in js/stall.js so the shell player and a browser's video element are watched by one
     set of numbers, and those numbers can be argued about in a test instead of on a television. All this does
     is connect that rule to the real playhead and to the hub's way of re-opening a copy it already chose. */
  bus.on('buffering', (d) => { starving = !!(d && d.buffering); });

  /* A projection — the page filling the screen, or the element's own player taking the picture — can
     park the inline clock without the stream dying, and a heal spent mid-projection re-opens the
     address underneath it, so the picture then resumes from whatever the element still holds. While
     the projection is up the rule is held quiet; a genuine freeze is healed the moment the page owns
     the picture again. */
  const projected = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
  stall = createWatchdog({
    // Starving while still wanted counts as playing: that is the situation worth healing. A deliberate pause
    // does not, and neither does a title that has finished.
    state: () => {
      const state = c.state();
      // A fullscreen element with no frame still needs startup recovery.
      const active = wanted && c.target && !swapping && (!projected() || state.frameReady === false)
        && !c.ended && !terminalError;
      return { ...state, playing: !!(active && (state.playing || starving || state.buffering)) };
    },
    heal: () => {
      // One silent heal per copy per film, and what it spends itself on matters. A copy the hub has
      // watched fail to carry its own bitrate does not get better by being reopened — the hub says so in
      // the progress answer — so the heal moves to a smaller copy at the same position. A copy the hub
      // is happy with only hiccuped, and a reload of the same bytes is the right and cheapest answer.
      if (canSwitchAutomatically() && (starving || c.state().buffering || c.copyTooSlow())) {
        automaticSwitches++;
        return c.giveUpOnCurrent();
      }
      return c.retry();
    },
    onHealing: (d) => bus.emit('healing', d),
    onHealed: () => bus.emit('healed', {}),
    describe: () => {
      const p = (c.target && c.target.picked) || {};
      return {
        label: p.label || p.id || 'this copy',
        alternates: (c.sources || []).filter((s) => !c.isFailed(s)).length,
      };
    },
    onStuck: (d) => bus.emit('stuck', d),
    // Allow a cold single source more time. Auto can rotate sooner if another copy exists.
    startupMs: () => canSwitchAutomatically() ? 8000 : 30000,
    watchStartup: true,
  });

  // The decoder is the authority on the tracks that actually exist in the file. The hub's answer is the
  // authority on what it measured; when the hub could not measure (no ffprobe, a cold copy), the native
  // player's `scenix:tracks` event is the only list the settings sheet can offer. Keep the controller's
  // list in step with it instead of showing "0 tracks" over a file that has two.
  bus.on('tracks', (d) => {
    if (!d || d.from === 'hub' || d.from === 'player') return;
    const a = d.audio || [];
    const t = d.text || [];
    if (a.length) c.audioTracks = a;
    /* An addon-sourced emission (`from: 'addon'`, see useHubSubs above) carries text the controller
       already folded — `c.textTracks.concat(c.hubSubs)` — so storing it back would hand tracks()
       the same hub subtitles twice, once inside c.textTracks and once appended again, and every
       addon row would render twice in the sheet. The fold is skipped for it; the re-emit below
       still runs, being the only news the screen gets that addon subtitles landed. */
    if (t.length && d.from !== 'addon') c.textTracks = t;
    if (a.length && !c.selectedAudio) {
      const def = a.find((x) => x.default) || a[0];
      c.selectedAudio = def && def.id;
    }
    bus.emit('tracks', { audio: c.audioTracks, text: c.textTracks, from: 'player' });
  });

  // A new copy is a clean slate: no reload has been spent on this one and no question has been asked about it.
  let terminalError = false;
  bus.on('error', () => { swapping = false; terminalError = true; });
  bus.on('retrying', () => {
    if (terminalError) stall.reset();
    terminalError = false;
  });
  bus.on('target', () => { terminalError = false; starving = false; needRenegotiate = false; stall.reset(); });

  /* A switched copy arrives with a fresh set of caption tracks and every one is born hidden: the choice
     the viewer made lives in this controller, not in the element. The overlay reads whichever track this
     session already picked — by id where the file or our own loader carries ids, by language where a
     remuxed mov_text track stays anonymous — so it wakes up pointing at the same words after every switch
     instead of making the viewer choose again. */
  const vtt = backend.video && backend.video.textTracks;
  if (vtt) {
    vtt.addEventListener('addtrack', () => {
      const sel = c.selectedSub;
      if (!sel) return;
      const entry = (c.textTracks || []).find((x) => String(x.id) === String(sel))
        || (c.hubSubs || []).find((x) => String(x.id) === String(sel));
      if (!entry) return;
      // Anonymous captions decoded from a container must be loaded without being drawn: 'hidden' parses
      // their cues into the wrapper while our overlay owns the pixels.
      const owned = backend.subEls ? new Set(Array.from(backend.subEls.values(), (e) => e.track)) : new Set();
      for (let i = 0; i < vtt.length; i++) {
        const tr = vtt[i];
        if (owned.has(tr)) continue;
        if (sameAudioLanguage(tr.language, entry.language)) tr.mode = 'hidden';
      }
      if (typeof backend.requestCues === 'function') backend.requestCues(sel);
    });
  }

  stallWatch = setInterval(() => stall.tick(), 1000);
  return c;
}

/**
 * One honest line about what is happening to the picture. A slow stream is not an error, and a viewer
 * who is told which of the two they have stops blaming the television.
 */
export function describePlayback(player, extra = {}) {
  const t = player.target || {};
  const st = extra.state || player.state();
  const seeders = extra.seeders !== undefined ? extra.seeders
    : (t.torrent && t.torrent.seeders !== undefined ? t.torrent.seeders : null);

  if (extra.error) return { tone: 'bad', text: extra.error };

  if (st.durationMs && st.videoWidth && st.videoHeight && extra.stats) {
    return {
      tone: 'info',
      text: `${st.videoWidth}x${st.videoHeight} · ${player.backend === 'native' ? 'TV player' : 'browser player'}`
        + (t.mode ? ` · ${t.mode}` : '')
        + (seeders !== null ? ` · ${seeders} sharing` : ''),
    };
  }

  if (extra.buffering) {
    if (seeders === 0) return { tone: 'warn', text: 'Waiting for someone to share this copy — 0 people have it right now' };
    if (seeders !== null) return { tone: 'warn', text: `Buffering slowly — ${seeders} ${seeders === 1 ? 'person' : 'people'} sharing this copy` };
    return { tone: 'warn', text: 'Buffering' };
  }

  if (t.slow && t.neededMbps && t.measuredMbps !== undefined) {
    // A rate of 0 Mbps at the start of a copy is usually the handshake window before bytes flow, not a
    // verdict on the link. Speaking over a picture that is already moving taught viewers to distrust the
    // line ("it says 0 and yet the film plays"). Only warn when the screen is actually suffering —
    // buffering, stalled, or frozen before the first frame — and let a smooth ride stay silent.
    const suffering = Boolean(extra.buffering || extra.stalled || st.buffering)
      || (st.playing === false && !st.positionMs);
    if (suffering) {
      return {
        tone: 'warn',
        text: `This link is delivering ${t.measuredMbps} Mbps and the file needs ${t.neededMbps} — another copy may play smoother`,
      };
    }
  }
  if (t.status === 'slow' || t.status === 'warming') {
    return { tone: 'warn', text: 'The hub is still warming this copy — the first minute may stutter' };
  }
  if (t.kind === 'hls' && player.backend === 'video' && !player.nativeHls) {
    return { tone: 'warn', text: 'This browser may not support this HLS stream' };
  }
  if (player.backend === 'video' && !t.remux?.transcode && t.videoCodec && !canPlayVideo(t.videoCodec)) {
    return { tone: 'warn', text: 'This copy is ' + String(codecFamily(t.videoCodec)).toUpperCase()
      + ', which this browser cannot draw — the TV app plays it' };
  }
  // Warned only when the element really receives Matroska. A gateway copy arrives as fragmented MP4
  // because the hub re-wrapped it, and warning about a container nobody ever handed the decoder turned a
  // play that was working into one that looked like it might not be.
  if (t.probe && t.probe.contentType === 'video/x-matroska' && player.backend === 'video' && !t.remuxed) {
    return { tone: 'warn', text: 'This copy is Matroska — it can stutter in a browser until the hub finishes re-muxing' };
  }
  if (t.negotiating || extra.negotiating) {
    return { tone: 'info', text: 'The hub is measuring your copies and picking the one that will play' };
  }
  // The hub holding a window of the film in memory is the difference between "it plays" and "it plays
  // and does not stop", and it is worth saying out loud once, because it is also the thing a paid service
  // does and this household is not paying one.
  const pb = t.prebuffer;
  if (pb && (pb.sec || pb.bytes)) {
    const how = pb.sec ? `${pb.sec}s` : `${Math.round((pb.bytes || 0) / 1048576)}MB`;
    return {
      tone: 'info',
      text: pb.complete
        ? `The hub is holding ${how} of this copy in memory so the picture does not stop`
        : `The hub started with ${how} buffered and is still reading ahead`,
    };
  }
  const live = player.stream;
  if (live && live.starved) {
    return { tone: 'warn', text: 'The people sharing this copy cannot carry it — the hub is looking for another' };
  }
  if (t.warnings && t.warnings.length) return { tone: 'warn', text: t.warnings[0] };
  return null;
}
