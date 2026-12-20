'use strict';
/*
 * core/readahead.js — the hub reads ahead of the player, so the player never waits on the swarm.
 *
 * Why this exists, in the hub's own words from a night of unwatchable films:
 *
 *   PLAY RATE IGNORED imdb:tt34890576 kbps=8389 reason=rateFloor
 *   REMUX START … file=1 audio=1 sub=none start=0ms range=0- plans=copy
 *   REMUX END id=… phase=body cause=stall elapsed=50029ms bytes=171504634
 *
 * 171 MB in 50 s reads like 27 Mbps and played like nothing at all: the first few seconds came out of
 * the engine's cache in a burst, and then the peers sent close to zero for the next 45, which tripped
 * the remux stall timer. A hub that pipes the engine straight to the screen passes every one of those
 * gaps through as a frozen picture. A paid caching service does not have this problem because the file
 * already sits on a fast server — it wins on *buffering*, not on magic. The free version of the same
 * effect is RAM in front of the player: pull from the peers as fast as they will push, hold a rolling
 * window of it, and let the screen read at LAN speed while the torrent bursts and pauses.
 *
 * One buffer per copy (`hash:fileId`), shared by everything that reads that copy:
 *
 *   · the native TV player's /app/v1/proxy request,
 *   · the browser's /app/v1/remux, whose ffmpeg reads the hub's own proxy on loopback (`wrapInput`),
 *   · the Play press itself, which reads a window here to learn what the copy really sustains.
 *
 * Those are the same bytes, not three downloads: the read a Play press makes to measure a copy IS the
 * pre-roll the film starts with. That is this module's second job, and the one the first log line above
 * was missing. `reason=rateFloor` means the only number on hand was "256 KB arrived in under 250 ms",
 * which proves the engine had the head of the file cached and proves nothing about the swarm. So the
 * Play press now reads continuously for `playback.sustainBudgetMs` and reports the WORST window of
 * `playback.rateWindowMs` inside it, not the average: playback dies in the worst window. On the night
 * above that measurement reads ~680 Mbps for the first window and ~0 for the second, and the copy that
 * "passed" a 256 KB probe is rejected before anyone presses play on it again.
 *
 * Bound, because RAM is not free and a reader that never stops is worse than a stall:
 *   · at most `playback.readAheadMB` bytes and at most `playback.readAheadSec` seconds of media,
 *     whichever is smaller — the seconds bound is what stops a 25 Mbps copy's cushion eating 300 MB;
 *   · at most `playback.readAheadCopies` copies held at once, least-recently-used out;
 *   · released `playback.readAheadIdleMs` after the last reader hangs up.
 * Past the bound the oldest bytes are dropped, and a player that wants one of them is seeking — which
 * costs one ranged request to the engine, exactly what it cost before this file existed.
 *
 * Every number comes from settings (core/settings.js DEFAULTS, editable in the Hub Settings screen) or
 * the environment at install time. No household-specific constant lives in this file.
 *
 * No npm: http from Node. This module does not throw into a request path — a buffer that cannot be
 * filled behaves like the pipe it replaced, only with the failure logged in words.
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');

const settings = require('./settings');
const hostrep = require('./hostrep');

/**
 * The identity every origin read carries when the copy itself states no headers. Free hosts have
 * learned to answer bare script UAs with 403s and fake 404s; an ordinary browser line and a same-host
 * Referer cost nothing and are what a person's own browser would have sent.
 */
const ORIGIN_UA = 'Mozilla/5.0 (Linux; Android 11; Smart TV) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/**
 * build 314: how many redirect hops one read may follow before the chain is itself the failure. The
 * probe layer walks the same chains with the same cap; a stream address that answers 302 is a redirect
 * to the real file, and a read that refuses to follow it holds zero bytes forever while the walk
 * buries a copy that would have streamed. Five hops is one more than any host measured in the log
 * needed (notorrent2 -> hostingersite, pixel.hubcloud -> rohitkiskk), and bounds a loop.
 */
const MAX_REDIRECT_HOPS = 5;

const log = (...a) => console.log(new Date().toISOString(), ...a);

/** Where this hub answers HTTP on its own box; the router sets it at listen so ffmpeg can read through it. */
let SELF_ORIGIN = '';
function setSelfOrigin(origin) { SELF_ORIGIN = String(origin || '').replace(/\/+$/, ''); }

function clampNum(raw, dflt, lo, hi) {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}

const MB = 1048576;

// build 96 loop: the http delivery path reports itself into the reputation ledger. Every settled range
// read from one origin feeds it, so a file host that serves tonight's ranges at tens of bytes per second
// is weighed down by tomorrow's seat order instead of being rediscovered on every press. Engine copies
// have no origin of their own to judge and simply never call this.
function repRecord(url, ok, bytes, openedAt) {
  let origin = '';
  try { origin = new URL(String(url || '')).origin; } catch (e) { return; }
  if (!origin) return;
  hostrep.record(origin, {
    ok: !!ok,
    bytes: Number(bytes) || 0,
    ms: Date.now() - (Number(openedAt) || Date.now()),
  });
}

/** Read fresh on every use: a PUT to /app/v1/settings takes effect on the next byte streamed. */
function cfg() {
  const p = settings.playback();
  return {
    on: p.readAhead !== false,
    direct: p.bufferDirect !== false,
    maxBytes: clampNum(p.readAheadMB, 96, 8, 4096) * MB,
    maxSec: clampNum(p.readAheadSec, 90, 5, 1800),
    conns: Math.round(clampNum(p.readAheadConns, 4, 1, 8)),
    chunkBytes: clampNum(p.readAheadChunkMB, 4, 1, 32) * MB,
    copies: Math.round(clampNum(p.readAheadCopies, 2, 1, 12)),
    idleMs: clampNum(p.readAheadIdleMs, 45000, 3000, 600000),
    // The pre-roll: how much picture exists before the first frame is promised to a screen.
    preSec: clampNum(p.preBufferSec, 15, 0, 600),
    preMB: clampNum(p.preBufferMB, 32, 1, 2048) * MB,
    preMs: clampNum(p.preBufferMs, 6000, 0, 30000),
    // The honest rate sample a Play press takes before it promises a copy to anyone.
    sustainMs: clampNum(p.sustainBudgetMs, 4000, 500, 30000),
    windowMs: clampNum(p.rateWindowMs, 2000, 250, 60000),
    // How many slow windows in a row, and how thin the cushion has to be, before the hub calls a copy
    // starving and lets the player move to a smaller one without asking the viewer.
    starvedWindows: Math.round(clampNum(p.starvedWindows, 2, 1, 20)),
    starvedFloor: clampNum(p.starvedFloor, 1, 0.2, 3),
    graceSec: clampNum(p.starvedGraceSec, 20, 0, 600),
    holdMs: clampNum(p.starvedHoldMs, 15 * 60e3, 10e3, 24 * 3600e3),
  };
}

/** The byte rate the copy's own bitrate needs; null until someone tells us its bitrate. */
function needBps(needMbps) {
  const m = Number(needMbps);
  return Number.isFinite(m) && m > 0 ? (m * 1e6) / 8 : null;
}

/**
 * The lowest bitrate estimate worth SIZING a cushion with.
 *
 * `needMbps` arrives as `videoSize / duration`, and when the hub never learned the duration the division
 * hands back numbers like 0.04 Mbps. On the fixture copy behind `scripts/check-gateway-seam.mjs` that
 * estimate pulled the window bound down from its 96 MB budget to its 2 MB floor — `/healthz` said
 * `boundMB=2` while the engine was streaming the same file at tens of megabytes a second — and a buffer
 * sized by a guess that thin starves the viewer it exists to protect. Below this line, size in megabytes
 * and by what the host is actually delivering; above it, seconds of film are the right unit.
 */
const MIN_TRUSTED_MBPS = 0.35;

/** Byte rate for sizing decisions: the copy's own bitrate only when that estimate is believable. */
function sizingBps(needMbps) {
  const m = Number(needMbps);
  if (!Number.isFinite(m) || m < MIN_TRUSTED_MBPS) return null;
  return needBps(m);
}

/**
 * The smallest pre-roll worth waiting for before the picture starts.
 *
 * An unmeasured copy has no trustworthy seconds-of-bitrate to be measured against, so it is judged in
 * bytes. Without this floor the wait target was `preBufferSec × 0.04 Mbps` ≈ 75 KB, which printed as
 * `targetMB=0`, and the hub then declared a copy that was streaming fine "has not handed the hub a single
 * byte" after eight presses five seconds apart — the black screen on a fresh install.
 *
 * Kept at 8 MB deliberately, and the reason it is not lower: this number is a definition of "ready", never
 * a wait. The press that calls preBuffer caps the wait with its own budget (index.js passes at most
 * PLAY_PREROLL_LIVE_MS), so a smaller floor buys no speed — it only moves the line where a copy stops being
 * called ready. Measured against the built-in engine on a real swarm, a cold head delivers 0.6-0.8 Mbps, so
 * 8 MB is ~90 s of that swarm and ~3 s of a healthy HTTP link; no press waits for it, and `complete=false`
 * alongside `bytes > 0` is a normal, honest answer that the play route already accepts. Lowering it to the
 * size a short wait can actually collect (1.5 s × 0.7 Mbps ≈ 0.13 MB) would let a copy that has produced
 * nothing answer as ready, which is the "This copy has not started moving yet" card on the television.
 */
const PREBUFFER_MIN_BYTES = 8 * MB;

/* ------------------------------------------------------------------ one copy, one buffer */

/**
 * One torrent file, one sequential reader, one bounded window of RAM.
 *
 * The window is [base, pos): `base` is the first byte still held, `pos` the first byte not yet fetched.
 * Consumers — an HTTP response to a screen, or ffmpeg's input — read out of that window at their own
 * pace. A consumer that wants a byte outside it is seeking: the reader is torn up and reopened there,
 * which costs one ranged request, the same price a seek cost before this module existed.
 */
class Copy {
  constructor(key, url, hash, fileId) {
    this.key = key;
    this.url = url;          // the engine's own loopback address for this file
    this.hash = hash;
    this.fileId = fileId;
    this.chunks = [];        // [{start, buf}] ascending and contiguous
    this.base = 0;           // first byte held
    this.pos = 0;            // first byte not yet fetched
    this.cursor = 0;         // next byte the engine has handed us
    this.fileSize = null;
    this.req = null;         // live engine request
    this.up = null;          // live engine response (the thing we pause and resume)
    this.resHeaders = null;  // what the engine answered the current reader with, for pass-through
    this.readerAt = null;    // the offset the current reader asked for
    this.paused = false;
    this.eof = false;
    this.error = null;
    this.everBytes = false; // has this copy ever put a byte on the wire for us
    this.anchor = 0;         // what the window is anchored to while nobody is reading (a pre-roll)
    this.sliding = false;    // measurement mode: drop behind the reader instead of pausing it
    this.readers = new Set(); // live consumers, each {off}
    this.lastUsed = Date.now();
    this.lastReadAt = 0;      // when a screen was last reading this, as opposed to the hub measuring it
    this.openedAt = Date.now();
    this.ttfbMs = null;
    this.needMbps = null;
    this.win = null;         // the sample window currently open
    this.windows = [];       // closed windows, oldest first
    this.slowRun = 0;        // consecutive valid windows under this copy's own bitrate
    this.starved = false;
    this.starvedAt = 0;
    this.seeks = 0;
    this.primeTarget = 0;    // a title-page pre-roll stops here, so browsing one title does not pull 96 MB
    this.listeners = new Set();
    // Parallel-range mode, for a plain internet copy rather than the engine's torrent. A free file host
    // rations each connection — measured on one tonight: 5 Mbps for the first 10 MB, down to 2 Mbps by
    // 25 MB, then a stall — so one sequential reader is the ceiling on the picture, not the film. The
    // same window is then filled by `readAheadConns` ranged reads at a time.
    this.ranges = false;
    this.originHeaders = {};   // what the host wants replayed (iKey, Referer) — the screen never sees them
    this.inflight = new Map(); // start byte -> {start, end, got, req, res, dead}
    this.queue = [];           // pieces that landed out of order, waiting for the hole before them
    this.chunkFails = 0;
    this.nextRetryAt = 0;
    // Where the last off-book (probe / gap) read ended, so a chain of them is recognised as playback.
    this.sideEnd = null;
    this.sideAt = 0;
    // A host that cuts one of our ranged reads has not refused the film: the read is re-issued after a
    // short backoff, and a screen watching a healthy body must not be told otherwise. `givenUp` is the
    // state that means "this copy will not answer", and only that state may cut a delivery short.
    this.givenUp = false;
    // The engine sometimes closes an open-ended read before the file's end: a paused reader, its own
    // stream timeout, or a swarm that has not produced the next piece. That is a shortfall, not the end
    // of the film. `shortReads` counts consecutive closes with no bytes in between, so a copy that keeps
    // doing it still gives up instead of looping.
    this.shortReads = 0;
    this.shortEnd = false;
  }

  tag() {
    if (this.ranges) {
      let where = '?';
      try { const u = new URL(this.url); where = u.hostname + u.pathname.slice(0, 28); } catch (e) { /* ? */ }
      return 'src=' + where;
    }
    return 'hash=' + String(this.hash).slice(0, 12) + ' file=' + this.fileId;
  }
  held() { return Math.max(0, this.pos - this.base); }

  /**
   * The cushion this copy is allowed to occupy: bytes, or seconds of ITS OWN bitrate, whichever is less.
   *
   * The seconds term only applies to a bitrate this hub believes (see MIN_TRUSTED_MBPS). Where there is no
   * believable estimate, the byte budget is the whole limit — and whatever rate the host has recently been
   * delivering counts as evidence about what a second of this film costs, which is the only measurement
   * available on a copy whose duration nobody published.
   */
  bound(c) {
    const bps = sizingBps(this.needMbps) || this.measuredBps();
    const bySec = bps ? bps * c.maxSec : Infinity;
    return Math.max(2 * MB, Math.min(c.maxBytes, bySec));
  }

  /** Bytes/second implied by the last window that actually measured something, or null. */
  measuredBps() {
    const w = this.lastValidWindow();
    return w && w.mbps > 0 ? sizingBps(w.mbps) : null;
  }

  /** The lowest offset anyone is still reading; the pre-roll anchor when nobody is. */
  front() {
    let f = null;
    for (const r of this.readers) if (f === null || r.off < f) f = r.off;
    return f === null ? this.anchor : f;
  }

  bufferedSec() {
    const bps = sizingBps(this.needMbps) || this.measuredBps();
    return bps ? this.held() / bps : null;
  }

  /** Throw the window away and start the sequential read again at `at`. */
  seekTo(at) {
    this.seeks++;
    // The window this seek cuts short says nothing about the host: half of it belongs to the offset we are
    // leaving. Scoring it as a rate is how a copy gets exiled for the hub's own bookkeeping.
    if (this.win) this.win.capped = true;
    // Said out loud, because a player probing a container's index does this to a cushion repeatedly, and
    // every one of these throws away bytes this box already paid the host for. When playback jumps
    // backwards and re-buffers, this line is the reason and it used to be invisible.
    log('READAHEAD SEEK', this.tag(), 'to=' + at, 'from=' + this.base + '-' + this.pos,
      'dropMB=' + Math.round(this.held() / MB), 'readers=' + this.readers.size);
    this.closeReader();
    this.chunks = [];
    this.queue = [];
    this.base = Math.max(0, at);
    this.pos = this.base;
    this.cursor = this.base;
    // The anchor is what `trim` keeps bytes ahead of while nobody is reading. Left at the offset the
    // previous fill was anchored to, it sits hundreds of megabytes in front of this new window and the
    // very next trim discards every chunk this seek just started — measured tonight, a resume to byte 0
    // lost its first 4 MB to a stale anchor left by a measurement 431 MB away, and the screen's head read
    // fell off the back of the window.
    this.anchor = this.base;
    this.eof = false;
    this.error = null;
    this.givenUp = false;
    this.shortReads = 0;
    this.shortEnd = false;
    if (this.ranges) this.planFetch(cfg());
    else this.openReader(this.base);
  }

  /** Start a sequential read at `at` if there is not one running and the file is not finished. */
  ensureReader(at) {
    // `eof` records that a sequential read ran to the end of the file, not that every byte the file has is
    // still inside the cushion. Eviction drops chunks behind a reader, and a screen can ask again for one
    // that was already fetched once -- refusing the reopen there under-delivers a body whose content-length
    // left in the headers, which is a clipped file to media3 and looks like a clean end in our own log. So
    // `eof` stops re-reading only where the file really is finished.
    const insideFile = Number.isFinite(this.fileSize) && this.fileSize > 0 && at < this.fileSize;
    if (this.ranges) {
      if (this.eof && !insideFile) return;
      const want = Math.max(0, at);
      if (Number.isFinite(this.fileSize) && this.fileSize > 0 && want >= this.fileSize) { this.markEof("asked-past-known-end"); return; }
      if (want < this.base || want > this.pos) { this.seekTo(want); return; }
      this.planFetch(cfg());
      return;
    }
    if (this.req) return;
    if (this.eof && !insideFile) return;
    const want = Math.max(0, at);
    if (Number.isFinite(this.fileSize) && this.fileSize > 0 && want >= this.fileSize) { this.markEof("asked-past-known-end"); return; }
    if (want !== this.pos) { this.seekTo(want); return; }
    this.openReader(want);
  }

  openReader(at, via, hops, seen) {
    this.closeReader();
    this.cursor = at;
    this.readerAt = at;
    if (!this.readers.size) this.anchor = this.sliding ? at : at;
    let u;
    try { u = new URL(via || this.url); } catch (e) { this.error = 'bad engine url'; return; }
    // A live HLS playlist can hand us an https origin to keep pulling from, and this same copy then
    // reopens readers against it all evening. http.get on an https URL doesn't fail politely — it
    // throws and takes the whole hub with it, so the library is chosen from the URL, not the habit.
    const lib = u.protocol === 'https:' ? https : http;
    const headers = {
      // A browser-less client is the cheapest bot fingerprint there is; hosts that die on a bare
      // Java/curl UA are a common enough free-host habit that every read asks as a browser first.
      // Copy-specific headers can still override these; the seek's own Range outranks all of them.
      'User-Agent': ORIGIN_UA,
      ...this.originHeaders,
      Range: 'bytes=' + at + '-',
    };
    // Only the first hop names the origin it came from. A redirect target is a different host, and a
    // Referer from the old origin is a bot fingerprint there, not a courtesy.
    if (!via) headers.Referer = u.protocol + '//' + u.host + '/';
    const req = lib.get(u, { headers, agent: false, timeout: 120000 }, (got) => {
      // A seek may have replaced this request while its headers were in flight. Drain the stale response
      // without letting it overwrite the replacement reader's state.
      if (this.req !== req) {
        got.on('error', () => {});
        got.resume();
        return;
      }
      // build 96 loop: where this read began, so its settled bytes become a rate the ledger can judge.
      this.readFrom = at;
      const cr = got.headers && got.headers['content-range'];
      if (cr) { const m = /\/(\d+)\s*$/.exec(String(cr)); if (m) this.fileSize = Number(m[1]); }
      // build 314: a stream address that answers 30x is a redirect to the real file, not a read. The
      // probe layer walks these chains and the reference player follows them too; a reader that does
      // not records the 3xx as its response and holds zero bytes forever, and the walk buries a copy
      // that would have streamed. Measured in the log: TTFB status=302 on four sockets, heldMB=0,
      // then HOST SICK on a host that was only redirecting. The Range rides along to the target; a
      // target that answers a plain 200 to a ranged read is handled by the NO-RANGE fallback below.
      const loc = got.headers && got.headers.location;
      if (got.statusCode >= 300 && got.statusCode < 400 && loc) {
        let next = null;
        try { next = new URL(loc, u); } catch (e) { next = null; }
        const chain = seen || new Set([u.toString()]);
        got.resume();
        if (!next || chain.has(next.toString()) || (hops || 0) >= MAX_REDIRECT_HOPS) {
          this.error = !next ? 'bad redirect target'
            : (chain.has(next.toString()) ? 'redirect loop' : 'redirect chain too long');
          log('READAHEAD REDIRECT FAIL', this.tag(), 'status=' + got.statusCode,
            'hop=' + (hops || 0), 'url=' + this.url, this.error);
          repRecord(this.url, false, 0, this.openedAt);
          noteDataFail(this.url);
          this.closeReader();
          this.wake();
          return;
        }
        log('READAHEAD REDIRECT', this.tag(), 'hop=' + ((hops || 0) + 1), 'status=' + got.statusCode,
          'from=' + u.host + u.pathname, '->', next.host + next.pathname, 'range=' + at + '-');
        chain.add(next.toString());
        // Detach the answered socket from bookkeeping and re-open the same offset at the target. The
        // old request is left to drain on its own; the re-open closes whatever remains of it.
        if (this.req === req) this.req = null;
        if (this.up === got) this.up = null;
        this.openReader(at, next.toString(), (hops || 0) + 1, chain);
        return;
      }
      if (got.statusCode === 416 || got.statusCode >= 400) {
        this.error = got.statusCode === 416 ? 'past end of file' : 'engine HTTP ' + got.statusCode;
        this.eof = this.eof || got.statusCode === 416;
        log('READAHEAD REFUSED', this.tag(), 'status=' + got.statusCode, 'range=' + at + '-',
          'url=' + this.url, this.error);
        repRecord(this.url, false, 0, this.openedAt);
        // A route-level refusal (not a rate limit, not the end of the file) is the engine answering a question
        // about *this copy*: it lists the torrent as resident and then says there is nothing to stream. Until
        // this is reported back, the hub keeps offering it — keep-warm re-opens every couple of minutes, and
        // every press waits out the whole pre-buffer before admitting it has no byte. The gateway turns the
        // report into an escalating penalty, which is what stops one dead copy being first choice all evening.
        if ([404, 405, 501].includes(got.statusCode)) {
          try {
            const gw = require('./gateway');
            if (typeof gw.markUnfetchable === 'function') {
              gw.markUnfetchable(this.hash, 'the engine listed this copy but refused to stream it (HTTP '
                + got.statusCode + ')');
            }
          } catch (e) { log('READAHEAD COLD REPORT FAILED', this.tag(), e.message); }
        }
        got.resume();
        this.closeReader();
        this.wake();
        return;
      }
      this.up = got;
      this.resHeaders = { status: got.statusCode || 200, headers: got.headers };
      if (this.ttfbMs === null) {
        this.ttfbMs = Date.now() - this.openedAt;
        log('READAHEAD TTFB', this.tag(), 'ms=' + this.ttfbMs, 'range=' + at + '-',
          'status=' + (got.statusCode || 200));
      }
      this.newWindow();
      got.on('data', (b) => { if (this.up === got) this.append(b); });
      got.on('end', () => {
        if (this.up !== got) return;
        // build 96 loop: a closed read reports what it delivered; an empty one reports nothing, which is
        // exactly the fact the ledger needs about a crawling host.
        repRecord(this.url, !!this.everBytes, Math.max(0, this.pos - (this.readFrom || 0)), this.openedAt);
        // `end` only means the file is finished when the read actually reached its end. The cushion
        // pauses this reader at its bound to respect a TV's bitrate; TorrServer then closes the idle
        // connection, and treating that as EOF told the player a 114 MB film ended at 23.8 MB. media3
        // read the cut as a corrupt Matroska header ("No valid varint length mask found") and failed a
        // copy that plays. A short close is remembered and reopened from `pos` by the body loop.
        const known = Number.isFinite(this.fileSize) && this.fileSize > 0;
        if (!known && !this.everBytes) {
          // The host answered and closed without ever sending a byte, on a read whose file size it never
          // named. That is not the end of the film: there was no beginning either. Calling it EOF froze the
          // copy at zero bytes — `ensureReader` returns early on eof, so nothing re-opened the read — and
          // every later press found an empty buffer, until the picker ended a copy that answers a plain
          // ranged GET in five milliseconds with "has not handed the hub a single byte, 8 presses in a row".
          this.error = this.error || 'engine closed the read without a byte';
          this.shortReads = (this.shortReads || 0) + 1;
          if (this.shortReads >= 4) this.givenUp = true;
          log('READAHEAD EMPTY END', this.tag(), 'range=' + at + '-', 'url=' + this.url,
            'shortReads=' + this.shortReads, 'the host closed a read it had started, having sent nothing');
        } else if (!known || this.pos >= this.fileSize) {
          this.markEof("host-closed-at-or-past-size");
        } else {
          this.shortReads = (this.shortReads || 0) + 1;
          this.shortEnd = true;
          this.error = this.error || 'engine closed early at ' + this.pos + ' of ' + this.fileSize;
          if (this.shortReads >= 4) this.givenUp = true;
          log('READAHEAD SHORT END', this.tag(), 'pos=' + this.pos, 'size=' + this.fileSize,
            'shortReads=' + this.shortReads);
        }
        this.closeReader();
        this.wake();
      });
      got.on('error', () => { if (this.up === got) { this.closeReader(); this.wake(); } });
      got.on('close', () => { if (this.up === got) { this.up = null; this.closeReader(); this.wake(); } });
    });
    req.on('timeout', () => {
      if (this.req !== req) return;
      this.error = 'engine read timeout';
      log('READAHEAD TIMEOUT', this.tag(), 'range=' + at + '-', 'url=' + this.url,
        'no response headers within 120000ms');
      repRecord(this.url, false, 0, this.openedAt);
      req.destroy();
    });
    req.on('error', (e) => {
      if (this.req !== req) return;
      const first = !this.error;
      if (!this.error) this.error = e.message || 'engine read failed';
      // Every other terminal state in this class reports itself; a socket that died quietly left the picker
      // staring at an empty buffer with nothing to say about why, which is how "still preparing" became a
      // minute of waiting for a host that had refused the connection. A destroy we asked for ourselves
      // (after the timeout line above) stays quiet.
      if (first) log('READAHEAD READ FAILED', this.tag(), 'range=' + at + '-', 'url=' + this.url, this.error);
      this.closeReader();
      this.wake();
    });
    this.req = req;
    this.newWindow();
    // This window opened on the way OUT, before the host answered anything. It gets closed either when the
    // response arrives (which opens a real one) or when the tick says its time is up; judging it as a rate
    // of 0 Mbps is what marked healthy copies slow, because every read spent part of a sample in here.
    if (this.win) this.win.preResponse = true;
  }

  closeReader() {
    const up = this.up; this.up = null;
    if (up) { try { up.destroy(); } catch (e) { /* already gone */ } }
    const rq = this.req; this.req = null;
    if (rq) { try { rq.destroy(); } catch (e) { /* already gone */ } }
    this.dropInflight();
    this.paused = false;
  }

  /** Is anything pulling bytes right now — one stream, or some number of ranged reads? */
  isActive() { return !!this.req || this.inflight.size > 0; }

  /* ------------------------------------------------ filling the window with ranged reads */

  /**
   * Keep `conns` ranged reads in flight just past the end of what we hold. This is the whole reason a
   * copy that a single socket delivers at 2 Mbps plays: four sockets pull three to four times that, and
   * the screen reads the cushion at LAN speed instead of waiting on one rationed connection.
   */
  planFetch(c) {
    if (!this.ranges || this.eof) return;
    if (this.held() >= this.capFor(c)) {
      // The cushion is full: stopping ourselves says nothing about the host's rate.
      if (this.win) this.win.capped = true;
      return;
    }
    if (Date.now() < this.nextRetryAt) return;
    if (this.chunkFails > 24) { this.error = 'host kept dropping our reads'; return; }
    // What is already coming counts as room used up. Four sockets each carrying 4 MB against a ceiling of
    // 11 MB is an over-fill the cushion then throws away, and on a host that rations each read, paying for
    // the same bytes twice is how a copy ends up slower than the one it replaced.
    if (this.capFor(c) - this.held() <= this.inflight.size * c.chunkBytes) return;
    let start = this.pos;
    let guard = 0;
    while (this.inflight.size < c.conns && guard++ < 16) {
      if (Number.isFinite(this.fileSize) && this.fileSize > 0 && start >= this.fileSize) {
        // The plan has run out of bytes to ASK for. That is not a verdict that the file has been read: this
        // branch is reached on the iteration right after queuing the chunk that covers the rest of a small
        // copy, so `eof` here means "one ranged read is still in flight and holds nothing yet", and the
        // consumer's wait (`find(offset) || eof || givenUp`) returns at once with an empty body. Measured in
        // play-decision-ladder 3c: `bytes=0-` on a 300 KB copy already served once answered 206 with
        // content-length=300000 and carried 0 bytes, 1 ms after READAHEAD REOPEN. Proven fixed by this
        // guard alone: body goes from 0/300000 to 300000/300000 across all three open spellings, 2/2 runs.
        // Leave the end-of-copy verdict to the paths that know bytes actually arrived
        // (`pos-reached-known-end`) or that this request starts past the end (:304 `asked-past-known-end`);
        // planning says nothing about either.
        break;
      }
      const end = Number.isFinite(this.fileSize) && this.fileSize > 0
        ? Math.min(start + c.chunkBytes - 1, this.fileSize - 1)
        : start + c.chunkBytes - 1;
      this.startChunk(start, end);
      start = end + 1;
    }
  }

  startChunk(start, end, via, hops, seen) {
    let u;
    try { u = new URL(via || this.url); } catch (e) { this.error = 'bad url'; return; }
    const mod = u.protocol === 'https:' ? https : http;
    const ent = { start, end, got: 0, req: null, res: null, dead: false };
    this.inflight.set(start, ent);
    const headers = {
      Accept: '*/*',
      'Accept-Encoding': 'identity',
      'User-Agent': ORIGIN_UA,
      ...this.originHeaders,
      Range: 'bytes=' + start + '-' + end,
    };
    // Only the first hop names the origin it came from. A redirect target is a different host, and a
    // Referer from the old origin is a bot fingerprint there, not a courtesy.
    if (!via) headers.Referer = u.protocol + '//' + u.host + '/';
    const req = mod.get(u, {
      headers,
      agent: false,
      timeout: 60000,
    }, (res) => {
      if (ent.dead) { res.resume(); return; }
      ent.res = res;
      // build 314: a stream address that answers 30x is a redirect to the real file, not a read. Node
      // does not follow redirects on our behalf, so a 302 here used to fall through to the data
      // handlers with an empty body: the chunk "finished" with zero bytes, heldMB stayed 0, the walk
      // measured "not one byte arrived", and the copy was buried while the reference player streamed
      // it. Measured in the log: TTFB status=302 on four sockets. The Range rides along to the
      // target; a target that answers a plain 200 to a ranged read falls through to NO-RANGE below.
      const loc = res.headers && res.headers.location;
      if (res.statusCode >= 300 && res.statusCode < 400 && loc) {
        let next = null;
        try { next = new URL(loc, u); } catch (e) { next = null; }
        const chain = seen || new Set([u.toString()]);
        res.resume();
        if (!next || chain.has(next.toString()) || (hops || 0) >= MAX_REDIRECT_HOPS) {
          this.failChunk(ent, !next ? 'bad redirect target'
            : (chain.has(next.toString()) ? 'redirect loop' : 'redirect chain too long'));
          this.wake();
          return;
        }
        // Retire this socket without counting a failure: a redirect is the host answering, not
        // refusing. Then re-issue the same range against the target and carry the chain along.
        ent.dead = true;
        try { if (ent.req) ent.req.destroy(); } catch (e) { /* already gone */ }
        try { if (ent.res) ent.res.destroy(); } catch (e) { /* already gone */ }
        if (this.inflight.get(start) === ent) this.inflight.delete(start);
        log('READAHEAD REDIRECT', this.tag(), 'hop=' + ((hops || 0) + 1), 'status=' + res.statusCode,
          'from=' + u.host + u.pathname, '->', next.host + next.pathname, 'range=' + start + '-' + end);
        chain.add(next.toString());
        this.startChunk(start, end, next.toString(), (hops || 0) + 1, chain);
        return;
      }
      const cr = res.headers && res.headers['content-range'];
      if (cr) { const m = /\/(\d+)\s*$/.exec(String(cr)); if (m) this.fileSize = Number(m[1]); }
      else if (res.statusCode === 200 && res.headers && res.headers['content-length'] && start === 0) {
        this.fileSize = Number(res.headers['content-length']);
      }
      if (res.statusCode === 416) {
        // Two different answers wear the same status. A range that starts **past** the end of the file says
        // the file is smaller than we planned -- learn the size from the reply, keep planning inside it, and
        // call it the end only when the bytes we still owe are beyond it. Reading any 416 as "everything is
        // read" poisoned copies whose four sockets were planned before the size was known: three landed past
        // the end of a 300 KB file, the cushion stopped at the first hole, and the screen starved 192 KB into
        // a 300 KB title while the copy believed itself finished.
        const crm = /\/(\d+)\s*$/.exec(String((res.headers && res.headers['content-range']) || ''));
        const known = crm ? Number(crm[1]) : this.fileSize;
        if (Number.isFinite(known) && known > 0 && known !== this.fileSize) this.fileSize = known;
        const pastEnd = Number.isFinite(this.fileSize) && this.fileSize > 0 && start >= this.fileSize;
        res.resume();
        this.inflight.delete(start);
        if (pastEnd) {
          if (this.pos >= this.fileSize) this.markEof("pos-reached-known-end");
          else {
            log('READAHEAD 416 PAST END', this.tag(), 'range=' + start + '-' + end,
              'size=' + this.fileSize, 'note=that range is past the end, not the end of the file');
            this.planFetch(cfg());
          }
          this.wake();
          return;
        }
        // A 416 for a range that sits *inside* the file keeps the meaning it always had here: this copy is not
        // going to give us bytes, and the consumer needs an end-of-copy verdict rather than patience. Retrying
        // that refusal was tried tonight and turned one small fixture into sixty identical reads in a second,
        // because a success anywhere resets the failure counter and `givenUp` never arrives.
        this.markEof("in-file-416-refusal");
        this.wake();
        return;
      }
      if (res.statusCode >= 400) { res.resume(); this.failChunk(ent, 'HTTP ' + res.statusCode); return; }
      if (res.statusCode === 200 && start > 0) {
        // It answered a range with the whole body: this host has no Range support, so several sockets
        // would each download the same film. Fall back to one sequential read from the top.
        log('READAHEAD NO-RANGE', this.tag(), 'range=' + start + '-' + end, 'note=sequential fallback');
        this.ranges = false;
        this.dropInflight();
        this.chunks = [];
        this.queue = [];
        this.base = 0; this.pos = 0; this.cursor = 0;
        this.openReader(0);
        return;
      }
      if (this.ttfbMs === null) {
        this.ttfbMs = Date.now() - this.openedAt;
        log('READAHEAD TTFB', this.tag(), 'ms=' + this.ttfbMs, 'range=' + start + '-' + end,
          'status=' + res.statusCode, 'note=ranges', 'conns=' + this.inflight.size);
      }
      if (!this.resHeaders) this.resHeaders = { status: res.statusCode || 200, headers: res.headers };
      if (!this.win) this.newWindow();
      let at = start;
      res.on('data', (b) => {
        if (ent.dead) return;
        ent.got += b.length;
        this.absorb(at, b);
        at += b.length;
      });
      res.on('end', () => {
        if (ent.dead) return;
        this.inflight.delete(start);
        this.chunkFails = 0;
        // Bytes arrived: whatever the host did a moment ago is no longer the truth about this copy.
        this.error = null;
        this.givenUp = false;
        if (Number.isFinite(this.fileSize) && this.fileSize > 0 && this.pos >= this.fileSize) this.markEof("pos-reached-known-end");
        this.planFetch(cfg());
        this.wake();
      });
      res.on('error', () => this.failChunk(ent, 'read failed'));
      res.on('aborted', () => this.failChunk(ent, 'host cut the read'));
    });
    req.on('timeout', () => { if (!ent.dead) { try { req.destroy(); } catch (e) {} this.failChunk(ent, 'no answer in 60s'); } });
    req.on('error', (e) => this.failChunk(ent, e.code || e.message || 'connect failed'));
    ent.req = req;
  }

  /** Land one piece of the file: bytes from a socket that finished before the one before it. */
  absorb(at, buf) {
    if (!buf || !buf.length) return;
    this.everBytes = true;
    // Round 98's paydown on the ranges path too. This is where a streaming copy's bytes actually land -
    // append() only runs on the sequential fallback - so a host that starts answering again has to climb
    // out of the sick count HERE, or a recovered host stays benched the full 180 s with nothing able to
    // clear it. Mirrors append(): bytes pay the count down by three, a steady pour climbs back at once.
    noteDataOk(this.url);
    if (this.ttfbMs === null) this.ttfbMs = Date.now() - this.openedAt;
    this.queue.push({ start: at, buf });
    if (!this.win) this.newWindow();
    this.win.bytes += buf.length;
    this.lastUsed = Date.now();
    // Only bytes that join the end of what we hold extend the window; the rest wait in the queue for the
    // hole in front of them, so `chunks` stays ascending and contiguous and `find()` stays honest.
    let moved = true;
    while (moved) {
      moved = false;
      for (let i = 0; i < this.queue.length; i++) {
        const q = this.queue[i];
        if (q.start === this.pos) {
          this.chunks.push(q);
          this.pos = q.start + q.buf.length;
          this.cursor = this.pos;
          this.queue.splice(i, 1);
          moved = true;
          break;
        }
      }
    }
    this.trim(cfg());
    this.wake();
  }

  failChunk(ent, why) {
    if (ent.dead) return;
    ent.dead = true;
    try { if (ent.req) ent.req.destroy(); } catch (e) { /* already gone */ }
    try { if (ent.res) ent.res.destroy(); } catch (e) { /* already gone */ }
    if (this.inflight.get(ent.start) === ent) this.inflight.delete(ent.start);
    this.chunkFails++;
    // A host that fails every read is a dead copy, and the picker should hear about it in the same words
    // it hears about an engine that will not answer.
    if (!this.everBytes) this.error = why;
    this.givenUp = this.chunkFails > 8;
    this.nextRetryAt = Date.now() + Math.min(8000, 300 * this.chunkFails);
    if (this.chunkFails <= 6 || this.chunkFails % 20 === 0) {
      log('READAHEAD CHUNK FAIL', this.tag(), 'range=' + ent.start + '-' + ent.end, 'why=' + why,
        'fails=' + this.chunkFails, 'heldMB=' + Math.round(this.held() / MB));
    }
    // Round 98: the failure is a fact about the HOST too - every copy riding a host that times out on
    // bytes deserves to sit with that fact, not be re-offered as though freshly measured.
    noteDataFail(this.url);
    this.wake();
  }

  dropInflight() {
    for (const ent of this.inflight.values()) {
      ent.dead = true;
      try { if (ent.req) ent.req.destroy(); } catch (e) { /* already gone */ }
      try { if (ent.res) ent.res.destroy(); } catch (e) { /* already gone */ }
    }
    this.inflight.clear();
  }

  append(buf) {
    if (!buf || !buf.length) return;
    this.everBytes = true;
    // Round 98: bytes arriving pay down the host's failure count instead of erasing it outright - a
    // host that answers one chunk in ten is still mostly dry, and only a steady pour climbs back into
    // favour at once.
    noteDataOk(this.url);
    // Bytes after a short close: the reader reopened and the host is answering again, so neither the
    // shortfall nor its counter is the current truth about this copy.
    if (this.shortEnd) { this.shortEnd = false; this.shortReads = 0; this.error = null; }
    if (this.ttfbMs === null) this.ttfbMs = Date.now() - this.openedAt;
    // A sequential stream's next byte goes after the last byte it actually handed over. `cursor` is meant
    // to say exactly that, and any bookkeeping that disagrees with the stream has to lose: file bytes at
    // the wrong offsets and the window serves the film out of order, which the player reads as a broken
    // container. Cheap to check, and it says so when it fires.
    if (!this.ranges && this.chunks.length) {
      const prev = this.chunks[this.chunks.length - 1];
      const end = prev.start + prev.buf.length;
      if (end !== this.cursor) {
        log('READAHEAD ALIGN', this.tag(), 'cursor=' + this.cursor, 'windowEnd=' + end);
        this.cursor = end;
      }
    }
    this.chunks.push({ start: this.cursor, buf });
    this.cursor += buf.length;
    this.pos = this.cursor;
    if (!this.win) this.newWindow();
    this.win.bytes += buf.length;
    this.lastUsed = Date.now();
    this.trim(cfg());
    this.wake();
  }

  /* ------------------------------------------------------------ rate measurement */

  newWindow() { this.win = { at: Date.now(), bytes: 0, capped: false }; }

  /**
   * Close the open window once it has run its length. Driven by the module tick, so a swarm that sends
   * nothing at all still scores a window — that is the case worth catching.
   */
  closeWindow(c) {
    if (!this.win) return;
    const ms = Date.now() - this.win.at;
    if (ms < c.windowMs) return;
    const mbps = (this.win.bytes * 8) / 1e6 / (ms / 1000);
    // Two kinds of window say nothing about the swarm and must not score a rate. One where we stopped
    // asking because our own cushion was full: scoring it as 0 Mbps downgrades a copy that is genuinely
    // cached. And one that opened while the request was going out and closed before the host had answered
    // — it contains the handshake, not the film. That second case is what made a healthy copy look slow:
    // `PLAY RATE MEASURED … mbps=0.0 avg=4.11 … slow=true` on a torrent that had just served 8 MB in
    // 168 ms, because those bytes all landed in the window AFTER the response and the empty one before it
    // scored zero, and the verdict is taken as the worst window in the sample.
    const measured = !this.win.capped && (this.win.bytes > 0 || !this.win.preResponse);
    this.windows.push({ at: Date.now(), ms, bytes: this.win.bytes, mbps, valid: measured });
    if (this.windows.length > 12) this.windows.shift();
    const need = Number(this.needMbps);
    // A copy that has never handed over a single byte is warming, not starving: the engine is still
    // handshaking with the swarm, and the reader we leave open is exactly what warms it. Starvation is
    // the other thing — bytes came, the picture was moving, and then they stopped carrying it.
    // A screen that is reading — or read within the last minute — is the only voter here. The hub's own
    // pre-play fill (measurement cushions, pre-buffer priming) runs with no reader attached, and scoring
    // those warmup windows scored a copy that was simply still starting: two quiet windows during a fill
    // carried a slowRun that the picker and the player then read as "this copy is slow", which is how a
    // cold press that goes on to serve the picture perfectly got downgraded on the NEXT press.
    const watched = this.readers.size > 0 || Date.now() - (this.lastReadAt || 0) < 60000;
    if (measured && this.everBytes && watched && Number.isFinite(need) && need > 0) {
      // The bar here is the copy's own bitrate, not the picker's headroom: a copy feeding exactly its
      // bitrate is watchable, and one under it is eating the cushion.
      // A copy that was once too slow and then started carrying the picture is not too slow any more.
      // Both flags have to come off — the one the picker consults and the one the player reads before it
      // spends its one silent heal — or a copy that recovered in two minutes stays exiled for fifteen and
      // the household watches a worse one out of a grudge.
      if (this.starved && mbps >= need * 1.2) {
        this.starved = false;
        this.slowRun = 0;
        slow.delete(String(this.hash));
        log('READAHEAD RECOVERED', this.tag(),
          'mbps=' + mbps.toFixed(1), 'need=' + need.toFixed(1),
          'was=' + (this.starvedAt ? Math.round((Date.now() - this.starvedAt) / 1000) + 's ago' : '?'));
      }
      if (mbps < need * c.starvedFloor) this.slowRun++; else this.slowRun = 0;
      if (this.slowRun >= c.starvedWindows) this.declareStarved(mbps);
    }
    this.newWindow();
    this.wake();
  }

  declareStarved(mbps) {
    if (this.starved) return;
    const c = cfg();
    const sec = this.bufferedSec();
    // A deep cushion and a slow window is a blip the buffer is there to absorb. The copy only counts as
    // starving once the cushion is thin enough that the picture is about to stop.
    if (sec !== null && sec > c.graceSec) return;
    // This map is a memory of *watched* failures. A copy that scored two quiet windows while the picker
    // was only measuring it never had a viewer to starve, and exiling it for fifteen minutes on a
    // transient hiccup — measured tonight: three presses in a row refused the only copy that plays,
    // because a two-second stall during measurement had been recorded as a starving viewer — is worse
    // than the problem the memory was built to solve. The picker's own per-press verdicts already handle
    // a slow copy; only a screen that was actually reading gets a vote here.
    if (!this.readers.size && Date.now() - this.lastReadAt > 10000) return;
    this.starved = true;
    this.starvedAt = Date.now();
    slow.set(String(this.hash), {
      at: Date.now(),
      until: Date.now() + c.holdMs,
      mbps: Math.round(mbps * 100) / 100,
      needMbps: Math.round((Number(this.needMbps) || 0) * 100) / 100,
    });
    log('READAHEAD STARVED', this.tag(),
      'mbps=' + mbps.toFixed(1),
      'need=' + (Number.isFinite(this.needMbps) ? this.needMbps.toFixed(1) : '?'),
      'windows=' + this.slowRun,
      'buffered=' + (sec == null ? Math.round(this.held() / MB) + 'MB' : sec.toFixed(1) + 's'),
      'runway=' + this.runway());
  }

  /** Seconds until the cushion runs dry at the last measured rate. `clear` when the rate carries it. */
  runway() {
    const need = needBps(this.needMbps);
    if (!need) return '?';
    const s = this.lastValidWindow();
    if (!s) return '?';
    const got = (s.mbps * 1e6) / 8;
    if (got >= need) return 'clear';
    return (this.held() / Math.max(1, need - got)).toFixed(1) + 's';
  }

  lastValidWindow() {
    for (let i = this.windows.length - 1; i >= 0; i--) if (this.windows[i].valid) return this.windows[i];
    return null;
  }

  /** The worst valid window in the recent past — the number that predicts a frozen picture. */
  worstWindow(count) {
    let worst = null;
    for (const w of this.windows.slice(-Math.max(1, count || 1))) {
      if (w.valid && (worst === null || w.mbps < worst)) worst = w.mbps;
    }
    return worst;
  }

  find(offset) {
    for (let i = this.chunks.length - 1; i >= 0; i--) {
      const ch = this.chunks[i];
      if (offset >= ch.start && offset < ch.start + ch.buf.length) return ch;
    }
    return null;
  }

  /** The ceiling right now: the whole cushion for a viewer, a fixed slice of it for a title-page pre-roll. */
  capFor(c) {
    const b = this.bound(c);
    return this.primeTarget ? Math.min(b, this.primeTarget) : b;
  }

  /** Enforce the window: drop what nobody needs, and stop asking when the buffer is full. */
  trim(c) {
    // Behind the slowest reader is dead weight. While nobody is reading, the anchor is where the read
    // started — and the bytes ahead of the anchor are the pre-roll the film is about to be handed, so
    // they are kept and the reader is merely paused at the bound. A measurement that pauses because the
    // cushion is full scores a capped window, which is the honest report of a copy already sitting in
    // RAM, and is never mistaken for 0 Mbps.
    const low = this.readers.size ? this.front() : this.anchor;
    // Never above the window itself: an anchor from a fill that has since been replaced must not be able
    // to eat the whole cushion.
    if (low > this.base) this.anchor = this.base;
    while (this.chunks.length && this.chunks[0].start + this.chunks[0].buf.length <= low) {
      this.base = this.chunks[0].start + this.chunks[0].buf.length;
      this.chunks.shift();
    }
    // Over the ceiling: what goes is the far end of a fill nobody has reached, never the part a screen is
    // about to read. This used to drop from the front, and the front of a pre-roll is exactly the head of
    // the film: measured tonight, the picker filled 16.8 MB, the cap ate bytes 0-5.6 MB, and the player's
    // very first request — offset 0, the byte the hub had just promised — found nothing, waited out its
    // header budget with the host silent behind a cancelled read, and the screen failed over. Trimming the
    // back instead costs one re-fetch at most and keeps every paid-for byte the viewer is about to want.
    const cap = this.capFor(c);
    let guard = 0;
    while (this.held() > cap && this.chunks.length && guard++ < 256) {
      if (this.chunks[0].start >= low) {
        const last = this.chunks[this.chunks.length - 1];
        // A sequential read has no ranges to re-request: its last chunk is the tail of the stream we are
        // standing inside, and the next byte it hands over belongs after THAT, not after a rewound
        // cursor. Measured tonight: the player's bandwidth estimate fell, `bound` fell with it from 96 MB
        // to 23.6 MB, this loop popped the live tail and rewound the cursor, and the response kept
        // streaming into a window filed at the wrong offsets — the TV then reported a source error on a
        // file that plays, at a different byte every time. A ranged fill can rewind because it just asks
        // for those bytes again; here the honest answer to "over the ceiling" is to pause the read below.
        if (!this.ranges && this.isActive() && last.start < this.cursor) break;
        this.chunks.pop();
        this.pos = this.cursor = Math.min(this.pos, last.start);
        // Out-of-order pieces past the new end are dead weight; the hole in front of them is where the
        // window is, so they would never be reachable from it.
        this.queue = this.queue.filter((q) => q.start < this.pos);
        continue;
      }
      const ch = this.chunks[0];
      const excess = this.held() - cap;
      if (ch.buf.length > excess) {
        this.base = ch.start + excess;
        this.chunks[0] = { start: this.base, buf: ch.buf.subarray(excess) };
        break;
      }
      this.base = ch.start + ch.buf.length;
      this.chunks.shift();
    }
    const full = this.held() >= cap;
    if (this.ranges) {
      // Nothing to pause: filling is a queue of ranged reads, so planFetch simply stops issuing new ones
      // while the cushion is full, and the window it stopped on scores as capped rather than 0 Mbps.
      if (full && this.win) this.win.capped = true;
      return;
    }
    if (full && this.up && !this.paused) {
      this.up.pause();
      this.paused = true;
      // A read we stopped ourselves cannot score a rate for the swarm.
      if (this.win) this.win.capped = true;
    } else if (!full && this.up && this.paused && this.held() < cap * 0.7) {
      this.up.resume();
      this.paused = false;
    }
  }

  /** Resolve when `pred` holds, or after `ms`. Never rejects; a false answer means "still nothing". */
  waitFor(pred, ms) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; clearTimeout(timer); this.listeners.delete(ent); resolve(v); } };
      let ent;
      try { if (pred()) return resolve(true); } catch (e) { return resolve(false); }
      ent = { pred: () => { const v = pred(); if (v) finish(true); return v; } };
      this.listeners.add(ent);
      const timer = setTimeout(() => finish(false), Math.max(0, ms));
      if (timer.unref) timer.unref();
    });
  }

  // Which door closed. Six paths can end a copy, and they mean different things to whoever is reading a
  // short body: `pos-reached-known-end` is a finished file, `in-file-416-refusal` is one range refused
  // inside the file, `host-closed-at-or-past-size` is the upstream hanging up. The log used to say only
  // `cause=eof`, which made every truncation look like the same event.
  markEof(reason) {
    if (!this.eof) this.eofReason = reason;
    this.eof = true;
  }

  wake() {
    if (!this.listeners.size) return;
    for (const ent of Array.from(this.listeners)) {
      let ok = false;
      try { ok = ent.pred(); } catch (e) { ok = true; }
      if (ok) this.listeners.delete(ent);
    }
  }

  stats(c) {
    const w = this.lastValidWindow();
    const sec = this.bufferedSec();
    return {
      key: this.key,
      heldMB: Math.round((this.held() / MB) * 10) / 10,
      boundMB: Math.round(this.bound(c) / MB),
      bufferedSec: sec == null ? null : Math.round(sec),
      needMbps: Number.isFinite(this.needMbps) ? Math.round(this.needMbps * 100) / 100 : null,
      mbps: w == null ? null : Math.round(w.mbps * 100) / 100,
      runway: this.runway(),
      slowRun: this.slowRun,
      starved: this.starved,
      readers: this.readers.size,
      reading: this.isActive(),
      // Why this copy stopped pulling, if it did. A picker's strike and an operator's question are the same
      // question, and until now the only trace of a copy that froze at zero bytes was the absence of bytes.
      error: this.error || null,
      ended: Boolean(this.eof || this.givenUp),
      mode: this.ranges ? 'ranges' : 'stream',
      inflight: this.inflight.size,
      seeks: this.seeks,
      ttfbMs: this.ttfbMs,
      windows: this.windows.slice(-4).map((x) => ({ ms: x.ms, mbps: Math.round(x.mbps * 10) / 10, valid: x.valid })),
    };
  }
}

/* ------------------------------------------------------------------ the registry of copies */

const copies = new Map(); // 'hash:fileId' -> Copy

/**
 * Copies this hub has *watched* fail to feed a player, and how long they stay out of favour. A paid
 * service does not need this bookkeeping; a free hub that re-offers the torrent that starved the viewer
 * two minutes later, as if nothing had happened, is the household's "it buffers again" experience.
 */
const slow = new Map(); // hash -> {until, mbps, needMbps}
function isSlow(hash) {
  const s = slow.get(String(hash || ''));
  if (!s) return null;
  if (s.until < Date.now()) { slow.delete(String(hash || '')); return null; }
  return s;
}
function clearSlow(hash) { slow.delete(String(hash || '')); }

/** The same bookkeeping for a copy named by url rather than by hash. */
function slowFor(who) { const k = keyOf(who); return k ? isSlow(k) : null; }
function clearSlowFor(who) { const k = keyOf(who); if (k) clearSlow(k); }

/**
 * What this hub has actually watched a copy do, in the words a refusal needs.
 *
 * Why this exists: the picker already measures every copy it seats, and when a copy delivers nothing it
 * writes "measured 0.0 Mbps over 4080ms" into `tried[]` — a complete, honest diagnosis. What it then did
 * with that diagnosis was serve the copy anyway as the best of a bad lot, and the viewer spent the next
 * fifteen seconds finding out on the television. The measurement was never the missing part; the missing
 * part was a single place that answers, from the cushion's own bookkeeping rather than from a fresh
 * guess, "has THIS copy ever put a byte on the wire, and for how long have we been asking?".
 *
 * `everBytes` is the discriminator that matters and it is deliberately not "rate is low". A copy that
 * once carried bytes and has now gone quiet is a swarm that stalled — a different fault, with a different
 * remedy (fail over, as StallBudget.kt already does). A copy that has NEVER carried a byte while this hub
 * held an open read is a copy that is not there, and saying so is the one thing that turns a generic
 * "nothing would play this title" into a cause the household can act on.
 *
 * Returns null when there is no cushion for this copy at all, which is not evidence either way.
 */
function noBytesFor(who) {
  const copy = get(who);
  if (!copy) return null;
  return {
    everBytes: !!copy.everBytes,
    askedMs: copy.openedAt ? Math.max(0, Date.now() - copy.openedAt) : null,
    ttfbMs: copy.ttfbMs,
    error: copy.error || null,
    shortReads: copy.shortReads || 0,
    givenUp: !!copy.givenUp,
    holds: Math.round((copy.held() / MB) * 10) / 10,
  };
}

/**
 * Hosts that answered a real byte request with "not there" — a 4xx out of the origin itself, not our
 * slowness bookkeeping — and how long they stay out of favour. This matters because one addon's links
 * share a host: measured on the live cache, 309 DesiFlix copies sat on a Heroku app that had been
 * deleted, each answering 404 for every path, and the picker offered them one after another because
 * each URL is signed and unique so every copy looked freshly measured-and-fine until it was opened.
 * One host refusing bytes is a fact about the host, so the ranking rule is allowed to say so.
 */
const deadHost = new Map(); // host -> { until, status }
function hostOf(who) {
  try { return new URL(String(who && who.url ? who.url : who)).host; } catch (e) { return ''; }
}
function markDeadHost(who, status) {
  const h = hostOf(who);
  if (h) deadHost.set(h, { until: Date.now() + 30 * 60 * 1000, status: Number(status) || 404 });
}
function deadHostFor(who) {
  const h = hostOf(who);
  if (!h) return null;
  const s = deadHost.get(h);
  if (!s) return null;
  if (s.until < Date.now()) { deadHost.delete(h); return null; }
  return s;
}

/* Round 98: the sibling of deadHost for a host that never refuses - it just stops answering. A
   signed-link addon keeps minting fresh URLs happily while its data plane times out every range GET;
   deadHost only hears status refusals, so such a host stays in favour and gets offered copy after copy
   (measured live: twenty-eight available copies on one workers.dev host, every range ETIMEDOUT while
   every listing stayed fine). Chunk failures are counted per host here; a host that fails enough reads
   in a row sits sick for a few minutes, and any byte arriving from it clears the count again. */
const SICK_FAILS = 6;
const sickHost = new Map(); // host -> { fails, until }
function noteDataFail(who) {
  const h = hostOf(who);
  if (!h) return;
  const s = sickHost.get(h) || { fails: 0, until: 0 };
  s.fails++;
  s.until = Date.now() + (s.fails >= SICK_FAILS ? 180000 : 60000);
  sickHost.set(h, s);
  if (s.fails === SICK_FAILS) {
    log('READAHEAD HOST SICK', 'host=' + h, 'fails=' + s.fails,
      '- seating every copy below it out of favour for three minutes');
  }
}
function noteDataOk(who) {
  const h = hostOf(who);
  if (!h) return;
  const s = sickHost.get(h);
  if (s && s.fails) { s.fails = Math.max(0, s.fails - 3); sickHost.set(h, s); }
}
function dataSickFor(who) {
  const h = hostOf(who);
  if (!h) return null;
  const s = sickHost.get(h);
  if (!s || s.fails < SICK_FAILS) return null;
  if (s.until < Date.now()) { sickHost.delete(h); return null; }
  return s;
}

/**
 * One recent measured failure per copy, for the ranking to sit a JUST-failed copy below its
 * neighbours without retiring it (wave 312). The distinctions this preserves: `deadHost` is a fact
 * about a HOST ("every link on it refused bytes") and `slow` is a shun window; this is a fact about
 * ONE copy — "this press measured it and it moved nothing (or barely moved)". A debrid link that
 * hiccupped once is still the fastest answer in the house tomorrow, and a cold swarm may be warm by
 * the next press, so the memo expires on its own and never claims `down` by itself. The play walk
 * writes it at its dead/zero-byte measurements; rules/source_ranking.js and rows/hero.js read it as
 * a soft demotion. Pure in-memory, no network — callers may peek it on render paths.
 */
const freshFail = new Map(); // key -> { at, mbps, error, needMbps }
const FRESH_FAIL_WINDOW_MS = 10 * 60 * 1000;
function noteFreshFail(who, info) {
  const k = keyOf(who);
  if (!k) return;
  freshFail.set(k, {
    at: Date.now(),
    mbps: info && Number.isFinite(info.mbps) ? info.mbps : null,
    error: info && info.error ? String(info.error) : null,
    needMbps: info && Number.isFinite(info.needMbps) ? info.needMbps : null,
  });
  if (freshFail.size > 400) {
    const cutoff = Date.now() - FRESH_FAIL_WINDOW_MS;
    for (const [key, hit] of freshFail) if (hit.at < cutoff) freshFail.delete(key);
    while (freshFail.size > 400) {
      let oldest = null;
      for (const [key, hit] of freshFail) if (!oldest || hit.at < oldest[1].at) oldest = [key, hit];
      if (!oldest) break;
      freshFail.delete(oldest[0]);
    }
  }
}
function freshFailFor(who, withinMs) {
  const k = keyOf(who);
  const hit = k ? freshFail.get(k) : null;
  if (!hit) return null;
  const ttl = Number(withinMs) > 0 ? Number(withinMs) : FRESH_FAIL_WINDOW_MS;
  if (Date.now() - hit.at > ttl) { freshFail.delete(k); return null; }
  return hit;
}
function clearFreshFailFor(who) { const k = keyOf(who); if (k) freshFail.delete(k); }

/**
 * The HTTP status a read failure names ("HTTP 404"), when the host actually spoke — as opposed to our
 * own silence ("no bytes yet", timeouts), which is warming and stays warming.
 */
function originRefusal(err) {
  const m = /HTTP (\d{3})/.exec(String(err || ''));
  if (!m) return 0;
  const n = Number(m[1]);
  if (n >= 400 && n < 500 && n !== 416) return n;
  if (n >= 500) return 502; // the hub's own word for "my upstream failed"
  return 0;
}

/**
 * The engine's own address for a copy — the only thing this hub reads a torrent through.
 *
 * `TORR_URL` is where the owner said the engine lives, and with `GATEWAY=auto` this hub started one of its
 * own on a random port instead. Whichever address a copy has actually been read through is therefore the
 * better guess for the next one, so it is remembered here; the configured value remains the fallback for a
 * hub that has not served a torrent yet this boot.
 */
let liveEngine = null;

function engineUrlOf(who, base) {
  const eng = String(base || liveEngine || process.env.TORR_URL || 'http://127.0.0.1:8090')
    .replace(/\/+$/, '');
  // Which path an engine answers on is the *engine's* fact, not ours: a MatriX-era server answers
  // `/play/<hash>/<file>`, the current TorrServer release answers only `/api/stream/<hash>/<file>`. A
  // hardcoded old-dialect path against a modern engine comes back 404, which looks identical to "this copy
  // produced no bytes", so the cushion silently never primes and every press answers `warming`. The gateway
  // probed that dialect, so the path comes from it. The require is lazy because gateway requires this file;
  // by call time its exports are complete.
  let path = '/play/' + who.hash + '/' + who.fileId;
  try {
    const gw = require('./gateway');
    if (typeof gw.enginePath === 'function') path = gw.enginePath(who.hash, who.fileId);
  } catch (e) { /* a hub process without a gateway keeps the old spelling */ }
  return eng + path;
}

/** Scheme+host+port of an address, or null if it is not a URL worth remembering. */
function originOf(addr) {
  try { const u = new URL(String(addr)); return u.origin; } catch (e) { return null; }
}

/**
 * The registry key for a copy: the engine's own address for a torrent, the URL for anything else. A
 * direct addon link is signed and unique per press, so the key is that URL — a re-resolve is a different
 * copy of the same film, and it gets its own cushion rather than reading someone else's stale bytes.
 */
function keyOf(who) {
  if (!who) return null;
  if (who.hash && who.fileId != null) return String(who.hash) + ':' + String(who.fileId);
  if (who.url) return 'u:' + crypto.createHash('sha1').update(String(who.url)).digest('hex').slice(0, 20);
  return null;
}

function get(who) {
  const key = keyOf(who);
  return key ? (copies.get(key) || null) : null;
}

/** The buffer for this copy, creating it if needed. null when read-ahead is switched off. */
function acquire(who) {
  const c = cfg();
  if (!c.on || !who) return null;
  const gateway = Boolean(who.hash && who.fileId != null);
  if (!gateway && !who.url) return null;
  // A plain internet copy is cushioned only while the household wants the hub between the screen and the
  // host. Turning it off puts every direct link back on one connection to wherever it came from.
  if (!gateway && !c.direct) return null;
  const key = keyOf(who);
  // A press knows where the gateway says this copy lives; the environment only knows where the owner once
  // told it to look. Prefer what the caller was just given, and remember that host as the live one.
  const givenEngine = gateway ? String(who.engineUrl || '').trim() : '';
  const givenOrigin = givenEngine ? originOf(givenEngine) : null;
  if (givenOrigin) liveEngine = givenOrigin;
  let copy = copies.get(key);
  if (!copy) {
    copy = gateway
      ? new Copy(key, givenEngine || engineUrlOf(who), String(who.hash), Number(who.fileId))
      : new Copy(key, String(who.url), key, 0);
    if (!gateway) {
      copy.ranges = true;
      copy.originHeaders = (who.headers && typeof who.headers === 'object') ? who.headers : {};
    }
    copies.set(key, copy);
    log('READAHEAD OPEN', copy.tag(), 'boundMB=' + Math.round(copy.bound(c) / MB), 'maxSec=' + c.maxSec,
      gateway ? 'mode=engine' : 'mode=ranges conns=' + c.conns + ' chunkMB=' + Math.round(c.chunkBytes / MB));
    if (copies.size > c.copies) evictOver(c);
  } else if (gateway && givenEngine && givenEngine !== copy.url) {
    // Two presses can name different hosts for one copy: with GATEWAY=auto this hub spawns its own engine
    // on a random port, while the address read-ahead derived from TORR_URL keeps refusing connections.
    // Measured tonight, every read of a copy that answers a plain ranged GET in five milliseconds went to
    // `http://127.0.0.1:8599/play/<hash>/0` → `connect ECONNREFUSED`, each press's pre-roll reported zero
    // bytes, and the picker ended the torrent with "has not handed the hub a single byte, 8 presses in a
    // row". Re-point the buffer at the engine this press was actually given, and say so.
    log('READAHEAD RETARGET', copy.tag(), 'from=' + copy.url, 'to=' + givenEngine);
    copy.url = givenEngine;
    // eof, error and shortReads here are verdicts about the host that went away, not about this copy; a
    // buffer that never took a byte from it is owed one clean attempt against the one that answered.
    if (!copy.everBytes) {
      copy.eof = false; copy.error = null; copy.givenUp = false; copy.shortReads = 0; copy.ttfbMs = null;
    }
    copy.closeReader();
  } else if (!gateway && who.headers) {
    // Same URL, fresher headers: a signed link can be re-presented with new request headers.
    copy.originHeaders = (who.headers && typeof who.headers === 'object') ? who.headers : copy.originHeaders;
  }
  copy.lastUsed = Date.now();
  return copy;
}

/**
 * Is a screen on this copy now, or was it here a moment ago? A player spends most of its life *between* two
 * range requests with no reader attached, and a copy the hub just measured is the film that screen is about
 * to watch, so `lastUsed` — not only the reader set — is the honest hotness signal for decisions that put
 * bytes at risk. (`declareStarved` deliberately uses `lastReadAt` instead: only a screen that really read
 * gets a vote in exile.)
 */
function isWatched(copy) {
  return copy.readers.size > 0 || Date.now() - (copy.lastUsed || 0) < 60000;
}

function evictOver(c) {
  const list = Array.from(copies.values()).sort((a, b) =>
    (isWatched(a) ? 1 : 0) - (isWatched(b) ? 1 : 0) || a.lastUsed - b.lastUsed);
  while (copies.size > c.copies && list.length) {
    const old = list.shift();
    // A copy the picker measured a moment ago is the film someone is about to watch, and the player
    // spends most of its life between two range requests with no reader attached. Dropping it for a
    // measurement cushion three candidates back is how a watched copy loses its 90 seconds of RAM and the
    // screen re-buffers from the top of the internet.
    if (isWatched(old)) break;
    drop(old, 'over the copy limit');
  }
  evictBytes(c);
}

/**
 * The copy COUNT cap says how many cushions this box may hold; it says nothing about how many
 * MEGABYTES. Browsing eight titles inside the 60 s watched window parks eight prime targets in RAM
 * while the count pass sits idle — prod logs showed total hold climbing past the configured ceiling
 * (86 MB held against a 96 MB cap, each copy inside its own window bound). The byte cap is the
 * number the box actually has: drop the least-recent unwatched copies first, and past 1.5x the cap,
 * drop recently-read copies nobody is reading THIS second, oldest first.
 */
function evictBytes(c) {
  let held = 0;
  for (const cp of copies.values()) held += cp.held();
  if (held <= c.maxBytes) return;
  const list = Array.from(copies.values()).sort((a, b) => a.lastUsed - b.lastUsed);
  for (const hard of [false, true]) {
    for (const old of list) {
      if (!copies.has(old)) continue;
      if (!hard && held <= c.maxBytes) return;
      if (hard && held <= c.maxBytes * 1.5) return;
      if (hard ? old.readers.size > 0 : isWatched(old)) continue;
      const h = old.held();
      drop(old, 'over the byte cap');
      held -= h;
    }
    if (held <= c.maxBytes) return;
  }
}

function drop(copy, why) {
  if (!copies.has(copy.key)) return;
  copies.delete(copy.key);
  copy.closeReader();
  log('READAHEAD DROP', copy.tag(), 'heldMB=' + Math.round(copy.held() / MB), 'reason=' + why);
}

/**
 * Close every buffer of one torrent except the file that is about to play.
 *
 * A torrent is one pipe: whatever the swarm can deliver is split between the readers this box keeps
 * open. Measured on a season pack with three readers at once — the title page's warm, an earlier press,
 * and this one — the file being measured received nothing in four seconds while the swarm was carrying
 * 1.5 Mbps to another file of the same torrent, and the press answered "warming" for a show that plays.
 * Only the file the viewer is about to watch keeps its cushion; the others cost the film the bandwidth
 * they hold.
 */
function dropSiblings(hash, fileId, why) {
  if (!hash) return 0;
  const keep = String(hash) + ':' + String(fileId);
  let dropped = 0;
  for (const [k, copy] of [...copies]) {
    if (k === keep || !k.startsWith(String(hash) + ':')) continue;
    drop(copy, why || 'another file of this torrent is the one playing');
    dropped++;
  }
  return dropped;
}

/** Tell a buffer what bitrate its copy needs, so "slow" can mean something other than a guess. */
function noteNeed(who, needMbps) {
  const copy = get(who);
  if (!copy) return;
  const n = Number(needMbps);
  if (Number.isFinite(n) && n > 0) copy.needMbps = n;
}

/* ------------------------------------------------------------------ measuring a copy */

/**
 * Read a copy continuously and report the rate its worst window sustained.
 *
 * Returns `{mbps, real, cached, avgMbps, bytes, ms, bufferedMB, windows}`:
 *   · `real: true` — at least one full window closed, so `mbps` is a rate the copy actually held for that
 *     long. This is the number the picker may act on, and the number `reason=rateFloor` never produced.
 *   · `cached: true` — our own cushion is already full of this copy and the sample could not add to it.
 *     The honest answer is that this file is sitting on a fast server, which is the whole advantage a
 *     paid service sells, and it is worth far more than a 256 KB sample of the same thing.
 *   · Neither: nothing meaningful arrived in the budget, and the copy is not ready rather than fast.
 */
async function sustain(copy, opts = {}) {
  const c = cfg();
  const budgetMs = Math.max(200, Math.min(c.sustainMs, Number(opts.budgetMs) || c.sustainMs));
  const need = Number(opts.needMbps);
  if (Number.isFinite(need) && need > 0) copy.needMbps = need;
  const at = Number.isFinite(Number(opts.at)) ? Math.max(0, Number(opts.at)) : copy.base;
  // A copy someone is READING right now (a /switch walks the queue without excluding the copy that is
  // playing) must not be reset and yanked: its starve history is what protects the viewer, and a seek
  // mid-read throws away the fill behind the player and measures across the seek. Sample only what
  // arrives from here on, from where the reader already sits.
  const serving = copy.readers.size > 0;
  copy.primeTarget = 0;   // a real viewer is reading now: the full bound applies
  const t0 = Date.now();
  copy.openedAt = t0;
  if (!serving) { copy.windows = []; copy.slowRun = 0; }
  const wBase = copy.windows.length;
  copy.sliding = true;   // keep the reader running: pausing it mid-sample hides the swarm's real rate
  if (!serving) copy.anchor = at;
  // The buffer is one contiguous byte interval. Bytes behind the playhead
  // cannot establish that the requested part of the title is ready.
  const ahead = () => at >= copy.base && at < copy.pos ? copy.pos - at : 0;
  const alreadyHeld = ahead();
  // A copy this hub measured moments ago and already holds a real cushion for is not cold. Re-sampling it
  // from zero threw away the paid-for fill and made every warm press pay the whole measurement budget
  // again — measured: a second press eight seconds after the first still spent 3.9 s measuring a copy
  // whose head was already in RAM, and picked a worse copy while doing it. Answer from the cushion
  // instead; the reader that follows keeps scoring it live, and a copy that went quiet since is caught
  // by the last-valid-window check below rather than by paying twice.
  // Four megabytes is enough banked cushion to honour a warm press from RAM: a few seconds of a typical
  // bitrate, and the reader that follows keeps scoring the copy live. Sixteen demanded a fill no free
  // host reliably reaches before the budget ends, so warm presses kept paying a full measurement.
  const warmStop = Math.max(4 * MB, Math.min(c.preMB, 16 * MB));
  // Five minutes, not one: a title page primes its opening copy while the viewer reads the synopsis or
  // wanders one shelf over, and a minute expired that bank before their thumb landed on Play - measured
  // tonight, a resume press sixty-three seconds after its own pre-roll paid a full measurement again over
  // bytes this box still held. The eviction keeps the fill anchored either way; only the verdict window
  // was short.
  if (!serving && copy.everBytes && !copy.starved && !copy.eof && !copy.error
      && alreadyHeld >= warmStop && Date.now() - (copy.lastUsed || 0) < 300000) {
    copy.sliding = false;
    const prior = copy.lastValidWindow();
    log('READAHEAD WARM REUSE', copy.tag(), 'heldMB=' + Math.round(alreadyHeld / MB),
      'idleSec=' + Math.round((Date.now() - (copy.lastUsed || 0)) / 1000));
    return {
      mbps: prior ? Math.round(prior.mbps * 100) / 100 : null,
      short: false,
      avgMbps: null,
      real: false,
      cached: true,
      bytes: 0,
      ms: Math.max(1, Date.now() - t0),
      bufferedMB: Math.round((alreadyHeld / MB) * 10) / 10,
      windows: [],
    };
  }
  // Bytes we already hold stay held: they were paid for a moment ago and the player is about to want them.
  // What this sample measures is what arrives from here on.
  if (serving || (copy.base <= at && (at === copy.base || at < copy.pos))) copy.ensureReader(copy.pos);
  else copy.seekTo(at);
  const startPos = copy.pos;
  const deadline = t0 + budgetMs;
  // Stop early when the copy has already answered the only question this press cares about: is it
  // carrying its own bitrate into a cushion thick enough to start? The rest of the budget exists to
  // watch a curve decay over tens of megabytes; a copy clearing its own bitrate with a banked cushion
  // has passed that test, and the reader that follows keeps scoring it live. One full window counts as
  // an honest verdict here only because the bar is the copy's own bitrate, not the picker's headroom.
  const bar = Number.isFinite(need) && need > 0 ? need * c.starvedFloor : 0;
  const saturated = () => {
    if (Date.now() - t0 < c.windowMs || ahead() < warmStop) return false;
    let worst = null;
    for (const w of copy.windows.slice(wBase)) {
      if (w.valid && (worst === null || w.mbps < worst)) worst = w.mbps;
    }
    return worst !== null && worst >= bar;
  };
  await copy.waitFor(() => Date.now() >= deadline
    || (!copy.isActive() && copy.windows.length > wBase)
    || saturated(), budgetMs + 80);
  const earlyExit = Date.now() < deadline;
  // Close whatever window is still open so a sample taken over 4 s always reports both of its halves.
  // A short final window counts: a Play press that spent a second on the host's time-to-first-byte has
  // less than a full window left to judge, and answering "no rate to judge" for a copy that is visibly
  // moving is how a hub ends up refusing everything. The verdict is the WORST window in the sample, so a
  // brief window can only ever make a copy look slower than it is, never faster.
  if (copy.win && Date.now() - copy.win.at >= Math.min(c.windowMs, 400)) {
    copy.closeWindow({ ...c, windowMs: Math.min(c.windowMs, 400) });
  }
  const ms = Math.max(1, Date.now() - t0);
  const bytes = Math.max(0, copy.pos - startPos);
  copy.sliding = false;
  copy.lastUsed = Date.now();
  let worst = null;
  let validWindows = 0;
  const sample = copy.windows.slice(wBase); // only windows opened during THIS sample belong to the verdict
  for (const w of sample) if (w.valid) { validWindows++; if (worst === null || w.mbps < worst) worst = w.mbps; }
  const avg = (bytes * 8) / 1e6 / (ms / 1000);
  // One window is not a rate. The engine hands over its cached head at tens of MB/s and then goes quiet,
  // and a sample that only ever saw the head called a torrent with a dead swarm 14 Mbps — the picture
  // then froze 30 seconds in. A verdict has to be able to see the collapse, so it needs more than one
  // window of the thing it is judging.
  // Two windows is the standing rule for "measured". A copy that banked a full cushion while clearing
  // its own bitrate inside one complete window earned the same verdict early; calling that sample
  // "short" would throw a fast copy away and make the walk try its neighbour instead.
  const real = worst !== null && (validWindows >= 2 || (earlyExit && worst >= bar));
  const cushion = ahead();
  return {
    mbps: real ? worst : avg,
    // Bytes arrived but the sample was too short to be a rate: unproven, not proven fast and not proven
    // slow. The picker must not spend its choice on it while anything else can be tested.
    short: worst !== null && validWindows < 2,
    avgMbps: Math.round(avg * 100) / 100,
    real,
    // The cushion is already full of this copy and the sample could not add to it: the honest answer is
    // that this file is sitting on a fast server, which is the whole thing a paid service sells.
    cached: !real && cushion > 0 && cushion >= Math.min(copy.bound(c), Math.max(c.preMB, 8 * MB)),
    bytes,
    ms,
    bufferedMB: Math.round((cushion / MB) * 10) / 10,
    windows: sample.slice(-4).map((w) => ({
      ms: w.ms, mbps: Math.round(w.mbps * 10) / 10, valid: w.valid,
    })),
  };
}

/**
 * Start filling a copy before anyone presses Play.
 *
 * A title page is where the swarm has time the Play button does not. This opens the same buffer the
 * player will read and fills a fixed slice of it (24 MB by default), then pauses. On Play, the measurement
 * finds those bytes already in RAM (`cached: true`), so the press is a LAN read instead of a cold wait.
 * It is deliberately small: browsing ten titles must not pin a gigabyte of film.
 */
function prime(who, opts = {}) {
  const c = acquire(who);
  if (!c) return false;
  const need = Number(opts.needMbps);
  if (Number.isFinite(need) && need > 0) c.needMbps = need;
  const bytes = Number(opts.bytes);
  c.primeTarget = Math.max(2 * MB, Math.min(c.bound(cfg()), Number.isFinite(bytes) ? bytes : 24 * MB));
  c.anchor = Math.max(0, Number(opts.at) || 0);
  // Said out loud when the fill starts off zero: a resume pre-roll that silently begins mid-film and then
  // measures `cached` on the press is the whole point of this feature, and an offset that never arrives is
  // the first thing to suspect when the press still reads cold.
  if (c.anchor > 0) log('READAHEAD PRIME OFFSET', c.tag(), 'atMB=' + Math.round(c.anchor / MB), 'targetMB=' + Math.round(c.primeTarget / MB));
  // The idle clock starts at the fill, not at the first read: a pre-roll nobody has touched yet is still
  // on schedule for its press.
  c.primedAt = Date.now();
  c.ensureReader(c.anchor);
  return true;
}

/**
 * Keep pulling until the cushion holds this much picture, or the clock says start anyway.
 * Called after the copy is chosen, from the same buffer the measurement filled, so on a warm copy this
 * returns at once and the first frame costs the player nothing.
 */
async function preBuffer(copy, opts = {}) {
  const c = cfg();
  copy.primeTarget = 0;
  const wantSec = clampNum(opts.sec != null ? opts.sec : c.preSec, c.preSec, 0, 600);
  const wantBytes = clampNum(opts.bytes != null ? opts.bytes : c.preMB, c.preMB, MB, 4096 * MB);
  const budgetMs = clampNum(opts.budgetMs != null ? opts.budgetMs : c.preMs, c.preMs, 0, 30000);
  // What counts as "enough to start". Two rules the old line broke:
  //   · an unmeasured copy is judged in BYTES, never in seconds of a bitrate nobody knows — the estimate
  //     from `videoSize/duration` on a copy with no duration is ~0.04 Mbps, which made the target 75 KB
  //     (`targetMB=0`) and let a healthy torrent be called silent;
  //   · the target can never fall below PREBUFFER_MIN_BYTES unless the copy's own bound is smaller, so the
  //     wait is always long enough to see whether bytes are arriving at all.
  const bps = sizingBps(copy.needMbps) || copy.measuredBps();
  const byRate = bps ? Math.max(0, wantSec) * bps : Infinity;
  // A copy shorter than the pre-roll can never "complete" a target larger than itself: measured on the
  // 24 MB fixture, the hub had every byte of the film in RAM and still answered "still being prepared"
  // press after press against a 32 MB target. The file's own length is the ceiling.
  const end = Number.isFinite(copy.fileSize) && copy.fileSize > 0 ? copy.fileSize : Infinity;
  const target = Math.min(
    Math.max(
      Math.min(wantBytes, byRate, copy.bound(c)),
      Math.min(PREBUFFER_MIN_BYTES, copy.bound(c)),
    ),
    end,
  );
  const t0 = Date.now();
  copy.sliding = false;
  // An error left over from a read this hub destroyed itself — a proxy response that ended, a re-target to
  // another engine port, a fill that stopped because the cushion was full — must not answer for THIS
  // attempt. Under load it did: the wait ended in one millisecond holding nothing, press after press, on a
  // copy that was delivering bytes to the same viewer through the proxy at that moment.
  if (!copy.isActive() && copy.error && !copy.eof && !copy.givenUp) copy.error = null;
  copy.ensureReader(copy.pos);
  // The wait ends when the cushion holds the target, or when this box has stopped pulling for a reason that
  // is about the copy. It used to end on `!copy.isActive()` as well, and that reads "no reader is attached
  // this instant": true the moment the cushion paused at its own bound, and true for the first millisecond
  // of every cold read while the request is still going out. Every verdict taken there was taken before the
  // thing being measured could report anything — the pre-roll returned in 1 ms with nothing held, index.js
  // answered 503, struck the copy, and a fresh install blacklisted a copy that was streaming fine.
  const settled = () => copy.eof || copy.givenUp || (Boolean(copy.error) && !copy.isActive());
  const done = () => copy.held() >= target || settled();
  if (Number.isFinite(target) && !done()) await copy.waitFor(done, budgetMs);
  const sec = copy.bufferedSec();
  return {
    ms: Date.now() - t0,
    bytes: copy.held(),
    MB: Math.round((copy.held() / MB) * 10) / 10,
    sec: sec == null ? null : Math.round(sec),
    targetMB: Number.isFinite(target) ? Math.round(target / MB) : null,
    // eof counts as complete: if the host finished, whatever it had is already here, and asking for more
    // of a file that has ended is how a full cushion got called "not ready".
    complete: !Number.isFinite(target) || copy.held() >= target || copy.eof,
  };
}

/* ------------------------------------------------------------------ serving a screen */

/**
 * The byte range this request asks for. Screens ask two ways: a `Range:` header (an ordinary player, a
 * seeking ffmpeg) or nothing at all (watch from the top). `start`/`end` seconds, which the app uses on
 * the remux route, mean nothing without the file's own length and are not used here.
 */
function rangeOf(req) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String((req.headers || {}).range || ''));
  if (!m) return { begin: 0, end: null, ranged: false };
  let begin = 0;
  let end = null;
  if (m[1]) begin = Number(m[1]);
  if (m[2]) end = Number(m[2]);
  if (!m[1] && m[2]) return { begin: null, end: null, suffix: Number(m[2]), ranged: true };
  // `bytes=500-0` is not a range: answering it would emit `Content-Range: bytes 500-0/…` and a
  // negative Content-Length — an HTTP parse error at the player where a clean 416 is the cure.
  if (end != null && end < begin) return { begin: 0, end: null, ranged: false, invalid: true };
  return { begin, end, ranged: true };
}

/**
 * How long a served consumer will wait for the buffer's reader to bring a byte it needs. Not a timeout on
 * playback — `serve` never cuts a body on a clock — just the ceiling on one wait before the loop re-checks
 * the engine's state and reports what stopped it.
 */
const BODY_WAIT_MS = 5 * 60e3;

/**
 * Serve one copy to one response out of the shared buffer, with the same shape as the pass-through proxy
 * it replaces: the engine's own status and range headers when they describe this range, 503 with the
 * hub's `warming` bargain when no bytes arrive in the header budget, and never a timeout on the body —
 * the whole point is that a quiet swarm is survived by the cushion instead of cut off.
 *
 * `opts.onReader` is called while a consumer is attached, so the gateway's keep-warm can tell that this
 * torrent is being watched and stop opening a competing reader at offset 0.
 */
/**
 * Is this request a peek at the index rather than a move? Bounded ranges, and anything sitting on the last
 * few megabytes of a file whose length we know, are what a container reader does to find its seek head.
 */
function isProbe(copy, want, c) {
  const span = want.end != null ? want.end - want.begin : null;
  // A container reader asks for a mouthful of index at a time — tens of kilobytes to a few hundred. A
  // bounded read of a megabyte or more is a screen asking for picture, and answering that off to one
  // socket instead of moving the cushion was measured at 0.28 Mbps on this host against a 0.43 Mbps
  // file: the film starved in plain sight while the window sat parked at the head, still "buffered".
  if (span != null && span >= 0 && span <= Math.max(1 * MB, c.chunkBytes / 4)) return true;
  const size = Number(copy.fileSize);
  if (Number.isFinite(size) && size > 0 && want.begin >= size - Math.max(16 * MB, c.chunkBytes * 4)) {
    // Sitting on the end of a known-length file is the seek head. But a long tail read there is the last
    // minutes of a film, and that belongs in the cushion like any other picture.
    return span == null || span <= Math.max(4 * MB, c.chunkBytes);
  }
  return false;
}

/**
 * One throwaway ranged read, straight from the host to the screen, outside the cushion's window.
 *
 * The window stays where the viewer is; this request gets its own socket for its few kilobytes and then
 * goes away. Nothing here feeds the rate windows on purpose — a 27 KB tail read says nothing about whether
 * the host can carry the picture, and scoring it would let a probe mask a stall.
 */
function sideRead(res, copy, want, t0) {
  return new Promise((resolve) => {
    const from = want.begin;
    const to = want.end != null ? want.end
      : (Number.isFinite(copy.fileSize) && copy.fileSize > 0 ? copy.fileSize - 1 : null);
    let u;
    try { u = new URL(copy.url); } catch (e) { resolve(false); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const range = 'bytes=' + from + '-' + (to == null ? '' : to);
    // The end of a torrent is the last thing the swarm has and the first thing a container asks for:
    // Matroska keeps its seek head (Cues) there, MP4 its `moov`. Asking the engine for that short tail as
    // a CLOSED range made it hang up without ever sending headers — measured on file 6 of 3eeb380d, where
    // `bytes=114407314-114412495` produced nothing in 60 s, while the same start written as an OPEN read
    // (`bytes=114407314-`) pulled those pieces and answered in 12 s, and answered in 20 ms on every read
    // after that. So a probe that runs to the end of a known-length file is asked for the way the engine
    // streams it, and the player still gets exactly the bytes it asked for: the engine's own content-range
    // ends on the last byte of the file, which is exactly the end of this probe.
    const size = Number(copy.fileSize);
    const openTail = Number.isFinite(size) && size > 0 && to === size - 1 && (to - from) < 8 * MB;
    const engineRange = openTail ? 'bytes=' + from + '-' : range;
    // A cold tail is a swarm fetch, not a seek: give it longer than the 30 s a normal probe gets, or the
    // screen pays that 30 s, gets nothing, re-tunes, and pays it again.
    const probeTimeoutMs = openTail
      ? Math.max(30000, Number(process.env.READAHEAD_TAIL_PROBE_MS || 75000))
      : 30000;
    // A range the engine has just failed to answer is not worth another 30 s of the viewer's evening.
    // A player reloads the same tail probe (Matroska Cues / MP4 moov) on every retry, so a swarm that
    // could not produce those bytes once kept the screen black for minutes: 30 s here, then the
    // player's own retries, then the app's same-copy retries. Answer the repeat at once instead, and
    // let the failover ask for a copy whose tail is actually cached.
    if (copy.sideFailRange === range && Date.now() - (copy.sideFailAt || 0) < 60000) {
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '2' });
      res.end(JSON.stringify({
        error: 'warming', warming: true, retryAfterMs: 2000,
        detail: 'the engine did not produce this range a moment ago',
      }));
      log('PROXY FAIL', copy.tag(), 'phase=headers', 'cause=probe-read-failed-recent', 'range=' + range);
      resolve(true);
      return;
    }
    const req = mod.get(u, {
      headers: { Accept: '*/*', 'Accept-Encoding': 'identity', ...copy.originHeaders, Range: engineRange },
      agent: false,
      timeout: probeTimeoutMs,
    }, (up) => {
      const cr = up.headers && up.headers['content-range'];
      if (cr) { const m = /\/(\d+)\s*$/.exec(String(cr)); if (m) copy.fileSize = Number(m[1]); }
      const headers = {};
      for (const k of ['content-type', 'accept-ranges']) {
        if (up.headers[k]) headers[k] = up.headers[k];
      }
      if (!headers['accept-ranges']) headers['accept-ranges'] = 'bytes';
      if (cr) headers['content-range'] = cr;
      headers['x-hub-probe'] = '1';
      delete headers['connection'];
      res.writeHead(up.statusCode || 200, headers);
      res.flushHeaders();
      log('PROXY TTFB', copy.tag(), 'ms=' + (Date.now() - t0), 'status=' + up.statusCode,
        'range=' + range, openTail ? 'note=probe-open-tail' : 'note=probe',
        'windowMB=' + Math.round(copy.held() / MB));
      let bytes = 0;
      let done = false;
      const finish = (cause) => {
        if (done) return;
        done = true;
        up.destroy();
        // Remember the far end of what we just delivered off-book: the next request that starts here is
        // a continuation, not a probe. Only when the host actually honoured the range — a host that
        // answered with a plain 200 full body delivered bytes from 0, and recording `from + bytes` as
        // the end would point the continuation test at bytes that were never fetched.
        copy.sideEnd = (up.statusCode === 206 || from === 0) ? from + bytes : null;
        // Bytes this host has put on the wire for the copy — even on a throwaway read outside the cushion —
        // are proof it is not silent. Measured under load (three hubs and two fixture engines alive at
        // once): the copy's own open read never got past its headers while the same viewer was pulling
        // 262 KB proxy reads of it, `prebuffer` reported zero bytes six presses running, and the picker
        // buried a torrent that was streaming. The strike answers "has this copy produced anything"; the
        // cushion answers "how much is in RAM". Only the first one belongs to the strike.
        if (bytes > 0) copy.everBytes = true;
        copy.sideAt = Date.now();
        if (cause === 'probe-read-failed') { copy.sideFailRange = range; copy.sideFailAt = Date.now(); }
        else if (cause === 'eof') { copy.sideFailRange = null; copy.sideFailAt = 0; }
        if (!res.writableEnded) { try { res.end(); } catch (e) { /* gone */ } }
        const secs = Math.max(0.001, (Date.now() - t0) / 1000);
        log(cause === 'eof' ? 'PROXY END' : 'PROXY CUT', copy.tag(), 'phase=body', 'cause=' + cause,
          ...(cause === 'eof' ? ['endedBy=' + (copy.eofReason || 'unset')] : []),
          'elapsed=' + Math.round(secs * 1000) + 'ms', 'bytes=' + bytes, 'note=probe',
          'windowMB=' + Math.round(copy.held() / MB));
        resolve(true);
      };
      up.on('data', (b) => { bytes += b.length; if (!res.write(b)) { try { up.pause(); } catch (e) { /* gone */ } } });
      // Backpressure must be released, not just applied. The engine answers a ranged read far faster
      // than a TV drains it, so `write()` returns false after the first socket buffer and the pause
      // above parks the upstream forever — the side read then sat for its 30 s timeout, delivered
      // ~160 KB, and the player saw a truncated body ("UnrecognizedInputFormatException" on a file the
      // engine had cached in full). Resume on drain, exactly like the cushion and the remux pump do.
      res.on('drain', () => { try { up.resume(); } catch (e) { /* gone */ } });
      up.on('end', () => finish('eof'));
      up.on('error', () => finish('probe-read-failed'));
      res.on('close', () => finish('client-disconnect'));
    });
    req.on('timeout', () => { req.destroy(); });
    req.on('error', (e) => {
      if (res.headersSent) { finishSide(res); resolve(true); return; }
      // The usual dead-tail shape: the engine never sends headers at all, so `finish` (which owns the
      // failure memory) is not on this path. Record it here too, or the next retry pays 30 s again.
      copy.sideFailRange = range;
      copy.sideFailAt = Date.now();
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' });
      res.end(JSON.stringify({ error: 'warming', warming: true, detail: 'probe read failed: ' + (e.message || e.code) }));
      log('PROXY FAIL', copy.tag(), 'phase=headers', 'cause=probe-read-failed', String(e.message || e.code || ''),
        'range=' + range);
      resolve(true);
    });
    req.end();
  });
}

function finishSide(res) {
  if (!res.writableEnded) { try { res.end(); } catch (e) { /* gone */ } }
}

async function serve(req, res, who, opts = {}) {
  const c = cfg();
  const copy = acquire(who);
  if (!copy) return false;
  if (Number.isFinite(Number(opts.needMbps)) && Number(opts.needMbps) > 0) copy.needMbps = Number(opts.needMbps);
  const headersMs = Math.max(1000, Number(opts.headersMs) || 45000);
  const tag = copy.tag();
  const t0 = Date.now();
  const want = rangeOf(req);
  if (want.invalid) {
    res.writeHead(416, { 'content-range': 'bytes */' +
      (Number.isFinite(copy.fileSize) && copy.fileSize > 0 ? copy.fileSize : '*') });
    res.end();
    return true;
  }

  if (want.begin === null) {
    // `bytes=-N`, a suffix read: a player probing the end of a container (Matroska keeps its seek head
    // there). The pass-through used to answer this itself, and a free file host often refuses it — the
    // 500 that a suffix range got tonight came back to the screen as ERROR_CODE_IO_BAD_HTTP_STATUS and
    // killed playback of a copy that was playing fine. Once a ranged cushion knows the file's length,
    // the suffix is just an absolute range and this box can answer it out of RAM.
    if (copy.ranges && want.suffix > 0 && Number.isFinite(copy.fileSize) && copy.fileSize > 0) {
      want.begin = Math.max(0, copy.fileSize - want.suffix);
      want.end = copy.fileSize - 1;
    } else {
      return false;
    }
  }
  const offset = want.begin;
  // What the cushion actually holds, right now. The old test treated an empty window as if it contained
  // every offset — `pos === base` made any number look inside — so a player probing the end of a
  // two-gigabyte file minutes before its first byte landed attached itself to a window that could never
  // answer, waited out the whole header budget, and failed over on a copy that was filling fine.
  const insideWindow = (o) => o >= copy.base && o < Math.max(copy.pos, copy.base + 1);

  // A player probing a container's index is not changing what it watches. Matroska keeps its seek head at
  // the END of the file and MP4 its moov atom there too, so ExoPlayer opens the front, reads a few
  // megabytes, hangs up, asks for the last 27 KB of a two-gigabyte file, and comes back — measured on this
  // exact copy tonight. A cushion has ONE window; following that probe means throwing away the 90 seconds
  // of film already in RAM, paying the host's time-to-first-byte again, and arriving back at the front with
  // nothing, which is how a request for the end of a file turned into "playback error / 2004". So a probe
  // that is small and outside the window is answered with one throwaway ranged read from the host, and the
  // window the screen is actually watching stays where it is. A real seek — an open-ended range far from
  // the window — still moves it, because then the viewer has genuinely moved.
  // …unless the screen is doing it repeatedly. A chain of bounded reads that each begin where the last one
  // ended is not an index peek, it is a player eating the film in mouthfuls; answer two mouthfuls from the
  // host and then move the cushion behind the next one, or the fill never gets where the viewer is.
  const continues = copy.sideEnd != null && Date.now() - copy.sideAt < 30000
    && Math.abs(offset - copy.sideEnd) <= Math.max(1 * MB, c.chunkBytes / 4);
  if (!insideWindow(offset) && !continues && isProbe(copy, want, c)
      && (copy.readers.size || copy.isActive() || isWatched(copy))) {
    return await sideRead(res, copy, want, t0);
  }
  // The screen re-opened a little *behind* the window. A player does this constantly: it stops one loader
  // and starts the next at its own playhead, which sits a few megabytes back because the cushion ran ahead
  // of it while the read was open. Chasing that with a seek throws away a forward fill this box already
  // paid the host for — measured tonight, eleven megabytes dropped and re-fetched every five seconds of
  // playback, which is the "it plays in chunks" complaint wearing its working clothes. Fill the small gap
  // behind with one throwaway read instead; the window the screen reads next second stays exactly where
  // it is, and the player's next request lands inside it out of RAM.
  const behind = copy.base - offset;
  if (behind > 0 && copy.held() > 0 && isWatched(copy)
      && behind <= Math.max(32 * MB, c.chunkBytes * 8)) {
    // The gap-fill exists so a cushion this box already paid for is not thrown away by chasing the player's
    // rewind — it is not rationing. Answering only the bytes between the request and the window was measured
    // as a 20 MB read of a 24 MB copy coming back with exactly 1,048,576 bytes (`x-hub-probe: 1`), because a
    // bounded read that starts behind the window is a screen asking for a SPAN, not an index peek: ExoPlayer
    // probes a container with exactly these overlapping front-of-file reads, and each one then re-asked for
    // what it had already been promised. Give the screen the whole span it named, off-book, and leave the
    // window where the viewer is; an open-ended read gets everything from here to the end of the file.
    const spanEnd = want.ranged && Number.isFinite(want.end) ? want.end : null;
    return await sideRead(res, copy, { begin: offset, end: spanEnd, ranged: want.ranged }, t0);
  }

  if (!insideWindow(offset)) copy.seekTo(offset);
  else copy.ensureReader(copy.pos);

  const first = await copy.waitFor(() => copy.find(offset) !== null || copy.eof || copy.givenUp, headersMs);
  if (!first || !(copy.find(offset) || copy.eof)) {
    const waited = Date.now() - t0;
    log('PROXY FAIL', tag, 'phase=headers', 'cause=readahead-no-bytes', 'elapsed=' + waited + 'ms',
      String(copy.error || (copy.req ? 'no bytes yet' : 'engine not answering')).slice(0, 120));
    if (typeof opts.onCold === 'function') opts.onCold(waited, copy.error);
    if (res.headersSent) { try { res.end(); } catch (e) { /* gone */ } return true; }
    // The host refused with a status, not with slowness. Every chunk came back HTTP 404 (or 403, or
    // 410) and the copy gave up on it — "warming, try again in 2 s" is then a lie that costs the
    // player a minute of retries and hides the failover it should be making. Answer with the origin's
    // own verdict, and remember it against the host: its other copies are in the same cold water.
    const refusal = originRefusal(copy.givenUp && !copy.everBytes ? copy.error : '');
    if (refusal) {
      // Only "this is not here" (404/410) is a fact about the HOST. A 403 or a 429 is the host
      // throttling THIS request: the same host happily serves the next one, and marking it dead
      // for half an hour took down working copies of other titles — the throttle we answer with
      // became an outage we caused. 5xx is the host's bad day, not its verdict.
      if (refusal === 404 || refusal === 410) markDeadHost(copy.url, refusal);
      log('PROXY ORIGIN REFUSED', tag, 'http=' + refusal,
        'host=' + hostOf(copy.url), 'the host answered that when the hub asked for bytes');
      res.writeHead(refusal >= 400 && refusal < 500 ? refusal : 502, {
        'content-type': 'application/json',
      });
      res.end(JSON.stringify({
        error: 'gone',
        originStatus: refusal,
        detail: 'the host holding this copy answered HTTP ' + refusal + ' when the hub asked it for bytes',
        hash: copy.hash,
        fileId: copy.fileId,
      }));
      return true;
    }
    res.writeHead(503, {
      'content-type': 'application/json',
      'retry-after': String(Math.ceil(((opts.retryAfterMs || 5000)) / 1000)),
    });
    res.end(JSON.stringify({
      error: 'warming',
      warming: true,
      detail: 'the hub has not had a single byte of this copy within ' + waited + 'ms',
      retryAfterMs: opts.retryAfterMs || 5000,
      hash: copy.hash,
      fileId: copy.fileId,
    }));
    return true;
  }
  if (copy.eof && !copy.find(offset)) {
    // The window has run to the end of the file and no longer holds the byte this request starts at. That is
    // NOT the same as an unsatisfiable range, and answering 416 to a satisfiable one is what a player reads
    // as a dead source.
    //
    // 416 belongs to exactly one case: the requested start is at or past the end of a file whose size we
    // actually know. Two separate censuses caught the other case being mislabelled -- a plain GET after a
    // cushion parked at the end (qa-runner: byte zero was always satisfiable), and `bytes=0-` / `bytes=1000-`
    // on a 300 KB fixture that had just been served end to end (play-decision-ladder 3c, red 4/4; media3
    // sends this form as its first request on some paths). The cushion had released the whole file as read,
    // so `find()` failed and the copy's own `eof` flag was read as the request's verdict.
    //
    // Fall through instead: `end` is derived from the real file size, the headers promise the bytes that
    // exist, and the body loop below rewinds (`seekTo(cursor)` when the window has moved past us, and the
    // once-per-body READAHEAD REOPEN when a finished copy must re-read a gap it evicted). An unknown size
    // also falls through, because "we have not learned how big this is" cannot justify calling a range
    // unsatisfiable. A range genuinely past the end still answers 416 with the size stated.
    const known = Number(copy.fileSize) > 0;
    if (known && offset >= copy.fileSize) {
      res.writeHead(416, { 'content-range': 'bytes */' + copy.fileSize });
      res.end();
      return true;
    }
  }

  const end = want.end != null ? want.end
    : (Number.isFinite(copy.fileSize) && copy.fileSize > 0 ? copy.fileSize - 1 : null);
  // Prefer the engine's own answer for this exact range: media3 checks content-range and content-length,
  // and the safest thing to send it is what the engine itself said when the buffer's reader asked.
  const sameRange = copy.resHeaders && copy.readerAt === offset && want.end == null;
  const hdrs = sameRange ? { ...copy.resHeaders.headers } : {};
  if (!sameRange) {
    hdrs['accept-ranges'] = 'bytes';
    if (want.ranged) {
      // A total this hub has never seen stays `*` (valid per RFC 9110): inventing `offset+1` used to
      // claim a file was one byte longer than the byte just asked for, and media3 takes content-range
      // totals at their word when it computes end-of-file.
      hdrs['content-range'] = 'bytes ' + offset + '-' + (end == null ? '*' : end)
        + '/' + (Number.isFinite(copy.fileSize) && copy.fileSize > 0 ? copy.fileSize : '*');
      if (end != null) hdrs['content-length'] = String(end - offset + 1);
    } else if (Number.isFinite(copy.fileSize) && copy.fileSize > 0) {
      hdrs['content-length'] = String(Math.max(0, copy.fileSize - offset));
    }
    if (copy.resHeaders && copy.resHeaders.headers['content-type']) {
      hdrs['content-type'] = copy.resHeaders.headers['content-type'];
    }
  }
  const status = sameRange ? copy.resHeaders.status : (want.ranged ? 206 : 200);
  const bufferedSec = copy.bufferedSec();
  hdrs['x-hub-buffered'] = String(Math.round(copy.held() / MB));
  hdrs['x-hub-buffered-sec'] = bufferedSec == null ? 'unknown' : String(Math.round(bufferedSec));
  delete hdrs['connection'];
  res.writeHead(status, hdrs);
  res.flushHeaders();
  log('PROXY TTFB', tag, 'ms=' + (Date.now() - t0), 'status=' + status,
    'range=' + ((req.headers || {}).range || 'none'), 'note=readahead',
    'bufferedMB=' + Math.round(copy.held() / MB));
  if (process.env.LOG_REQUESTS === '1') log('REQ', req.method, req.url, '->', status, '(readahead)');

  const consumer = { off: offset };
  copy.readers.add(consumer);
  copy.lastUsed = Date.now();
  copy.lastReadAt = Date.now();
  const offReader = typeof opts.onReader === 'function' ? opts.onReader() : null;
  let delivered = 0;
  let cause = 'eof';
  // What the headers already committed to. A body that ends short of this is a broken promise, whatever
  // the cushion's own flags say about having finished.
  const promised = end != null ? end - offset + 1
    : (hdrs['content-length'] != null && Number.isFinite(Number(hdrs['content-length']))
      ? Number(hdrs['content-length']) : null);
  let reopened = 0;
  let closedByClient = false;
  const onClose = () => { closedByClient = true; copy.wake(); };
  res.on('close', onClose);

  // The body is never cut on a clock. A quiet swarm waits for the buffer's reader to bring bytes, and if
  // the swarm stops altogether the engine closes the read and `cause=engine-error` says so in the log —
  // a truncated body is how the player learns to ask for a different copy.
  let cursor = offset;
  try {
    while (end == null || cursor <= end) {
      if (res.destroyed || closedByClient) { cause = 'client-disconnect'; break; }
      const ch = copy.find(cursor);
      if (!ch) {
        if (cursor < copy.base) { copy.seekTo(cursor); consumer.off = cursor; continue; }
        // This reader has caught up with the window. Ask trim whether the cushion is still full before
        // deciding the host is slow: trim counts what this screen has already read as free space, and a
        // paused upstream stays paused forever if nothing calls it.
        copy.trim(cfg());
        const gapInsideFile = Number.isFinite(copy.fileSize) && copy.fileSize > 0 && cursor < copy.fileSize;
        if (copy.eof && gapInsideFile && reopened < 1) {
          // The sequential read finished, then eviction dropped a chunk this screen had not reached — the
          // file has bytes we promised and the cushion no longer holds. `eof` used to make that look like
          // the end of playback, so the body stopped 1 MiB short and media3 got a clipped copy reported as
          // clean. Re-reading from here costs the chunks ahead of us, which is why this happens once per
          // body: a short file plays fine afterwards, a host with nothing left fails on the next verdict.
          reopened++;
          log('READAHEAD REOPEN', tag, 'at=' + cursor, 'fileSize=' + copy.fileSize,
            'held=' + Math.round(copy.held() / MB));
          copy.seekTo(cursor);
        } else if (!copy.isActive() && !copy.eof) {
          copy.ensureReader(cursor);
        }
        await copy.waitFor(() => !!copy.find(cursor) || copy.base > cursor || copy.eof || copy.givenUp
          || closedByClient, BODY_WAIT_MS);
        if (closedByClient) { cause = 'client-disconnect'; break; }
        // Another reader dragged the window past us (a seek, a second screen): follow it with one read.
        if (copy.base > cursor) { copy.seekTo(cursor); consumer.off = cursor; continue; }
        if (copy.find(cursor)) continue;
        cause = copy.eof ? 'eof' : (copy.givenUp || copy.error ? 'engine-error' : 'no-bytes');
        break;
      }
      const skip = Math.max(0, cursor - ch.start);
      let take = ch.buf.length - skip;
      if (end != null && ch.start + skip + take - 1 > end) take = end - (ch.start + skip) + 1;
      if (take <= 0) { cause = 'eof'; break; }
      const slice = ch.buf.subarray(skip, skip + take);
      cursor += slice.length;
      consumer.off = cursor;
      delivered += slice.length;
      // The cushion only shrinks when `trim` moves `base`, and nothing called trim while a screen was
      // reading. So a cushion that filled to its bound stayed "full" for the whole film: trim kept the
      // upstream paused, the engine closed the idle read, and the viewer ran into the end of a window
      // that should have been refilling behind them. Releasing what this reader has passed is what
      // resumes the read.
      copy.trim(cfg());
      if (!res.write(slice)) {
        await new Promise((resolve) => {
          const settled = () => {
            res.off('drain', settled);
            res.off('close', settled);
            resolve();
          };
          res.once('drain', settled);
          res.once('close', settled);
        });
        if (res.destroyed || closedByClient) { cause = 'client-disconnect'; break; }
      }
    }
  } catch (e) {
    cause = 'write-failed';
  } finally {
    res.off('close', onClose);
    copy.readers.delete(consumer);
    if (typeof offReader === 'function') offReader();
    copy.lastUsed = Date.now();
    copy.lastReadAt = Date.now();
  }
  const secs = Math.max(0.001, (Date.now() - t0) / 1000);
  const mbps = (delivered * 8) / 1e6 / secs;
  const last = copy.lastValidWindow();
  // A body that stops before the length we promised is a broken promise even when the cushion believes it
  // finished: media3 reads a short 200 as a clipped file and can play half a title without ever failing
  // over. Name that cause, and close the connection instead of ending it, so the player sees an error it
  // can act on rather than an apparently complete response.
  const shortBody = promised != null && delivered < promised && cause !== 'client-disconnect';
  if (shortBody && cause === 'eof') cause = 'short-body';
  log(cause === 'eof' ? 'PROXY END' : 'PROXY CUT', tag, 'phase=body', 'cause=' + cause,
    ...(cause === 'eof' || cause === 'short-body' ? ['endedBy=' + (copy.eofReason || 'unset')] : []),
    'elapsed=' + Math.round(secs * 1000) + 'ms', 'bytes=' + delivered,
    'mbps=' + mbps.toFixed(1), 'bufferedMB=' + Math.round(copy.held() / MB),
    'need=' + (Number.isFinite(copy.needMbps) ? copy.needMbps.toFixed(1) : '?'),
    'got=' + (last == null ? '?' : last.mbps.toFixed(1)),
    ...(shortBody ? ['promised=' + promised] : []));
  if (!res.writableEnded) {
    try {
      if (shortBody) res.destroy(); else res.end();
    } catch (e) { /* already gone */ }
  }
  return true;
}

/* ------------------------------------------------------------------ housekeeping */

// How long a filled pre-roll may sit unread before the idle pass takes it back. Five minutes matches the
// measurement-reuse window: the whole point of priming a title page is that a press lands minutes later,
// and prod logs showed the byte cap and the idle clock together throwing a finished 24 MB fill away
// seventy seconds after it landed - right as the viewer's thumb arrived.
const PRIME_IDLE_GRACE_MS = 5 * 60 * 1000;

const tick = setInterval(() => {
  const c = cfg();
  const now = Date.now();
  for (const copy of Array.from(copies.values())) {
    copy.closeWindow(c);
    copy.trim(c);
    // A cushion that stopped filling because it was full starts again as soon as a screen eats into it.
    if (copy.ranges) copy.planFetch(c);
    const grace = copy.primedAt ? Math.max(c.idleMs, PRIME_IDLE_GRACE_MS) : c.idleMs;
    if (!copy.readers.size && now - copy.lastUsed > grace) drop(copy, 'idle');
  }
  // Copies the watcher protected (read a moment ago, prime target filled) can each sit at their own
  // bound; only a global pass keeps the SUM inside readAheadMB between Play presses.
  evictBytes(c);
  for (const [h, s] of Array.from(slow.entries())) if (s.until < now) slow.delete(h);
}, 500);
if (tick.unref) tick.unref();

function status() {
  const c = cfg();
  const list = Array.from(copies.values()).map((x) => x.stats(c));
  return {
    enabled: c.on,
    copies: list.length,
    heldMB: Math.round(list.reduce((a, x) => a + x.heldMB, 0) * 10) / 10,
    limits: {
      readAheadMB: Math.round(c.maxBytes / MB),
      readAheadSec: c.maxSec,
      readAheadCopies: c.copies,
      readAheadIdleMs: c.idleMs,
      preBufferSec: c.preSec,
      preBufferMB: Math.round(c.preMB / MB),
      preBufferMs: c.preMs,
      sustainBudgetMs: c.sustainMs,
      rateWindowMs: c.windowMs,
      starvedWindows: c.starvedWindows,
      starvedFloor: c.starvedFloor,
      starvedGraceSec: c.graceSec,
      starvedHoldMs: c.holdMs,
    },
    buffer: list,
    outOfFavour: Array.from(slow.entries()).map(([h, s]) => ({
      hash: h.slice(0, 12), mbps: s.mbps, needMbps: s.needMbps,
      retryInMs: Math.max(0, s.until - Date.now()),
    })),
  };
}

/**
 * The address ffmpeg should read a torrent from: this hub's buffer, not the engine. One reader per copy
 * is both the RAM bound and the point — the engine keeps one sequential cache per torrent, and the
 * player, the remux and the hub's own read-ahead pulling separately is what makes it jump backwards.
 */
function wrapInput(engineUrl, needMbps, { forceProxy = false } = {}) {
  if (!SELF_ORIGIN) return null;
  if (!forceProxy) {
    const who = parseWho(engineUrl);
    if (!cfg().on || !who.hash || who.fileId == null) return null;
  }
  const need = Number(needMbps);
  return SELF_ORIGIN + '/app/v1/proxy?u=' + encodeURIComponent(engineUrl)
    + (Number.isFinite(need) && need > 0 ? '&need=' + need : '');
}

/**
 * What this hub is feeding a screen right now. Usually one copy, because usually one film is playing;
 * the answer is what /app/v1/progress carries back so a screen can learn that the picture it is showing
 * is about to stop before its own watchdog has to notice a frozen frame.
 */
function live() {
  const c = cfg();
  let best = null;
  for (const copy of copies.values()) {
    if (!copy.readers.size) continue;
    if (!best || copy.lastUsed > best.lastUsed) best = copy;
  }
  if (!best) return null;
  const w = best.lastValidWindow();
  const sec = best.bufferedSec();
  return {
    hash: String(best.hash).slice(0, 12),
    fileId: best.fileId,
    mbps: w == null ? null : Math.round(w.mbps * 100) / 100,
    needMbps: Number.isFinite(best.needMbps) ? Math.round(best.needMbps * 100) / 100 : null,
    bufferedMB: Math.round((best.held() / MB) * 10) / 10,
    bufferedSec: sec == null ? null : Math.round(sec),
    slowRun: best.slowRun,
    starved: best.starved,
    runway: best.runway(),
  };
}

function parseWho(u) {
  const m = /\/play\/([0-9a-fA-F]{40})\/(\d+)/.exec(String(u || ''));
  return m ? { hash: m[1].toLowerCase(), fileId: Number(m[2]) } : { hash: null, fileId: null };
}

/**
 * The same report as live(), but about the copy a GIVEN screen is reading, not "whichever watched
 * copy was touched last". Two screens on one hub: the bedroom's healthy 4K torrent used to get
 * downgraded by the living room's starved buffer, because /progress had no way to name its own copy.
 * A screen that says which URL it holds gets stats for exactly that copy; `null` means this hub is
 * not serving those bytes (a direct third-party URL), which the client reads as "judge for yourself".
 */
function statsFor(who) {
  const copy = get(who);
  if (!copy) return null;
  const w = copy.lastValidWindow();
  const sec = copy.bufferedSec();
  return {
    hash: String(copy.hash || copy.key).slice(0, 12),
    fileId: copy.fileId,
    mbps: w == null ? null : Math.round(w.mbps * 100) / 100,
    needMbps: Number.isFinite(copy.needMbps) ? Math.round(copy.needMbps * 100) / 100 : null,
    bufferedMB: Math.round((copy.held() / MB) * 10) / 10,
    bufferedSec: sec == null ? null : Math.round(sec),
    slowRun: copy.slowRun,
    starved: copy.starved,
    runway: copy.runway(),
  };
}

/**
 * Measure a plain internet copy *through* the cushion and then hand back what the cushion holds.
 *
 * This is the difference between the two answers a free file host gives. Measured on one tonight: a
 * single connection took 5 Mbps for the first ten megabytes, decayed to 2 Mbps by 25 MB and stopped
 * dead at 30 MB after 90 seconds, while four ranged reads in parallel carried 48 MB in 36 seconds.
 * The 256 KB probe samples the burst at the front of that curve and reports "3.9 Mbps, enough", which
 * is how a 1080p copy gets promised to a screen that then freezes four minutes in. Reading through the
 * buffer measures the curve instead of its first point, and the bytes it pulls are the pre-roll the
 * film starts with — so the measurement costs the viewer nothing they would not have waited for anyway.
 *
 * Returns the same shape as `sustain`, plus the pre-roll, so the picker can judge it with the same
 * arithmetic it already uses on a torrent.
 */
async function cushionUrl(url, headers, opts = {}) {
  const c = cfg();
  if (!c.on || !c.direct || !url) return null;
  const copy = acquire({ url: String(url), headers: headers || {} });
  if (!copy) return null;
  const need = Number(opts.needMbps);
  if (Number.isFinite(need) && need > 0) copy.needMbps = need;
  // A Play press has a deadline and several copies in front of it; take a fair share of what is left
  // rather than the whole of it. The floor is not arbitrary: a verdict needs a full window plus a second
  // partial one, and the host's time-to-first-byte (measured: 500-1000 ms on a cold signed link) is
  // already spent before the first window opens.
  const left = Number.isFinite(Number(opts.leftMs)) ? Math.max(0, Number(opts.leftMs)) : c.sustainMs;
  const budgetMs = left < 1200 ? Math.max(600, left)
    : Math.max(2000, Math.min(c.sustainMs, Math.floor(left * 0.65)));
  const at = Number.isFinite(Number(opts.at)) ? Math.max(0, Number(opts.at)) : 0;
  const m = await sustain(copy, { needMbps: need, at, budgetMs });
  // Then hold enough of it that the screen starts ahead of its own first frame. The cushion keeps
  // filling while the player reads, so this waits for the difference, not for the whole pre-roll.
  const pb = await preBuffer(copy, {
    sec: Number.isFinite(need) && need > 0 ? c.preSec : 10,
    bytes: Math.max(4, Math.min(c.preMB / MB, 8)),
    // build 95: nine hundred milliseconds of hold is enough head start for the screen; past that a cold
    // host just made the press slower without making the playback safer — the cushion keeps filling
    // while the player reads either way.
    budgetMs: Math.max(0, Math.min(900, left - budgetMs)),
  });
  return Object.assign(m, {
    prebuffer: pb,
    bufferedSec: pb.sec,
    runway: copy.runway(),
    conns: c.conns,
  });
}

module.exports = {
  cfg, acquire, get, drop, dropSiblings, noteNeed, isSlow, clearSlow, keyOf, slowFor, clearSlowFor,
  markDeadHost, deadHostFor, noteFreshFail, freshFailFor, clearFreshFailFor, originRefusal, noBytesFor,
  dataSickFor, noteDataFail, noteDataOk,
  sustain, preBuffer, prime, serve, status, wrapInput, parseWho, setSelfOrigin, engineUrlOf, live,
  statsFor, cushionUrl,
};
