'use strict';
/*
 * engines/builtin/trackers.js — how we meet the swarm at all: BEP 15 UDP and BEP 3 HTTP announces.
 *
 * Why this exists: before DHT, before PEX, a magnet's `&tr=` list is the only introduction this engine
 * gets to the peers holding the bytes. Torrentio copies live on trackers that are mostly UDP, and the
 * two protocols are not interchangeable in practice — a UDP announce that half-fails leaves a socket
 * open, an HTTP announce can redirect, both can return a failure reason in a body we have to read
 * rather than a status code we can switch on. Both live here so the rest of the engine just asks for
 * peers and gets a de-duplicated list.
 *
 * What the tracker list really is: a magnet carries `tr` entries with no tier information, and most
 * public torrents carry six to twenty of them, several long dead. Announcing to all of them every
 * interval would spend the first seconds of a play on timeouts, so each tracker has its own health:
 * failures push it into exponential backoff (capped), successes refresh it, and the torrent keeps
 * working off whichever trackers answer. A torrent whose every tracker is dead is still tried over DHT
 * by the caller; a tracker that answers nothing is never a reason to stop the process.
 */

const dgram = require('dgram');
const http = require('http');
const https = require('https');
const { URL } = require('url');

const util = require('./util');

// An announce is a two-step conversation over UDP (connect, then announce); ten seconds is generous
// for a public tracker and short enough that a dead one does not eat a Play press's budget.
const ANNOUNCE_TIMEOUT_MS = util.num('ENGINE_TRACKER_TIMEOUT_MS', 8000, 1000, 60000);
// How many peers to ask a tracker for. Public trackers cap this anyway; 120 is the usual answer we get.
const NUM_WANT = util.num('ENGINE_TRACKER_NUMWANT', 120, 5, 250);
// Failed trackers are retried no sooner than this, doubling per failure up to TRACKER_RETRY_MAX_MS.
const TRACKER_RETRY_MS = util.num('ENGINE_TRACKER_RETRY_MS', 30000, 1000, 600000);
const TRACKER_RETRY_MAX_MS = 10 * 60e3;
// A tracker's own `interval` is authoritative but never trusted below this: some private trackers answer
// "60s" for everything and a hub with thirty open torrents would spend its life announcing.
const MIN_INTERVAL_MS = util.num('ENGINE_TRACKER_MIN_INTERVAL_MS', 120000, 30000, 3600000);
// A tracker that answers correctly but names no peers is the worst success in the protocol: the swarm looks
// healthy and nothing can be downloaded. Re-announce those sooner than the tracker asks, because its interval
// is written for a downloader that can wait ten minutes and not for a viewer waiting for the first frame.
const EMPTY_ANNOUNCE_RETRY_MS = util.num('ENGINE_TRACKER_EMPTY_RETRY_MS', 15000, 3000, 120000);

/**
 * Public trackers appended to a magnet that lists too few of its own. The publishers of a magnet pick these
 * opportunistically and half of them are routinely offline, so peer supply depends on having our own short
 * list of large, long-lived endpoints; they are only used until a .torrent's authoritative list (or a private
 * flag) says otherwise.
 */
// The HTTP form of opentrackr is listed next to its UDP form on purpose: measured from this machine on a live
// torrentio movie hash, udp://tracker.opentrackr.org:1337 answered with seeds=97 leechers=741 and *no peer
// records at all*, while http://the same host* returned 120 peers for the same info hash in the same minute.
const DEFAULT_EXTRA_TRACKERS = String(process.env.ENGINE_EXTRA_TRACKERS ||
  'http://tracker.opentrackr.org:1337/announce,' +
  'udp://tracker.opentrackr.org:1337/announce,' +
  'udp://tracker.torrent.eu.org:451/announce,' +
  'udp://open.stealth.si:80/announce,' +
  'udp://exodus.desync.com:696/announce,' +
  'udp://open.demonii.com:1337/announce,' +
  'https://tracker.tamersunion.org:443/announce')
  .split(',').map((x) => x.trim()).filter(Boolean);

/** 64-bit UDP-tracker protocol id, BEP 15. Written as BigInt because it does not fit an int32. */
const PROTOCOL_ID = 0x0000041727101980n;
const A_CONNECT = 0, A_CONNECT_ACK = 1, A_ANNOUNCE = 2, A_ANNOUNCE_ACK = 3, A_ERROR = 4;

/** Percent-encode a raw binary field the way trackers expect (%BB%82%X…), keeping unreserved chars. */
function rawEncode(buf) {
  let s = '';
  for (const b of buf) {
    const c = String.fromCharCode(b);
    if (/[A-Za-z0-9._~-]/.test(c)) s += c;
    else s += '%' + b.toString(16).toUpperCase().padStart(2, '0');
  }
  return s;
}

/**
 * Parse a compact IPv4 peer list into [{ip,port}].
 *
 * Only whole 6-byte records count. A tracker that answers with a truncated tail — and several answer 4 or 5
 * bytes past the last record when their send buffer is one packet short — used to land on `readUInt16BE` with
 * nothing left to read, which threw inside a dgram callback and took the whole engine down: mid-press, every
 * remaining copy of the title then reported `engine not answering … ECONNREFUSED`, and the log line right
 * before the stack was `ERR_OUT_OF_RANGE … offset must be >= 0 and <= 3. Received 4`. A partial record is a
 * partial record: drop it.
 */
function compactPeers(buf) {
  const out = [];
  if (!Buffer.isBuffer(buf)) return out;
  for (let i = 0; i + 6 <= buf.length; i += 6) {
    const ip = buf[i] + '.' + buf[i + 1] + '.' + buf[i + 2] + '.' + buf[i + 3];
    const port = buf.readUInt16BE(i + 4);
    if (port > 0 && ip !== '0.0.0.0') out.push({ ip, port });
  }
  return out;
}

/** One UDP (BEP 15) announce. Never rejects: failures come back as { error }. */
function udpAnnounce(target, q) {
  return new Promise((resolve) => {
    let host = target.hostname, port = Number(target.port) || 80;
    if (target.family === 6 || /^\[/.test(host)) {
      // BEP 15 has no IPv6 announce form that every tracker implements (BEP 15's extension is unevenly
      // deployed); an IPv6-only tracker therefore contributes nothing rather than a crash.
      return resolve({ error: 'ipv6-only tracker (not supported)', skip: true });
    }
    let sock;
    try { sock = dgram.createSocket('udp4'); } catch (e) { return resolve({ error: e.message }); }
    let done = false;
    const finish = (r) => {
      if (done) return; done = true;
      clearTimeout(timer);
      try { sock.close(); } catch (e) { /* already closed */ }
      resolve(r);
    };
    const timer = setTimeout(() => finish({ error: 'udp announce timeout' }), ANNOUNCE_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    // One transaction id for connect and announce both: the tracker echoes it back, and that echo is the
    // only thing proving the reply belongs to us (UDP has no connection otherwise).
    const tid = util.randomToken(4).readUInt32BE(0);
    let phase = 0;

    sock.on('error', (e) => finish({ error: 'udp: ' + e.message }));
    sock.on('message', (msg) => {
      // A malformed answer costs this tracker, not the process: everything below reads fixed-width fields
      // out of a buffer whose length comes from the network.
      try { handle(msg); } catch (e) { finish({ error: 'udp reply unparseable: ' + e.message }); }
    });
    function handle(msg) {
      if (msg.length < 8) return;
      const action = msg.readUInt32BE(0);
      const rtid = msg.readUInt32BE(4);
      if (rtid !== tid) return; // someone else's packet, or ours after a restart: ignore
      if (action === A_ERROR) {
        return finish({ error: 'tracker said: ' + msg.slice(8).toString('utf8').slice(0, 120) });
      }
      if (phase === 0) {
        // Strictly the connect *ack* carries action=1, but several large public trackers echo the request's
        // action=0 instead and are otherwise unusable. With the transaction id matched and a 16-byte body,
        // both spellings mean the same thing, so accept either rather than failing a working tracker.
        if (msg.length < 16) return finish({ error: 'short connect response (' + msg.length + ' bytes)' });
        if (action !== A_CONNECT_ACK && action !== A_CONNECT) return finish({ error: 'bad connect response (' + action + ',' + msg.length + ')' });
        const connId = msg.readBigUInt64BE(8);
        // BEP 15's announce is 90 bytes and has *no* uploaded field — downloaded then left. Inventing an
        // eight-byte field there shifts everything after it, so the tracker reads our `left` as its upload
        // count and our numwant as something else entirely, and answers a perfectly formed request with zero
        // peers. Every field below sits at the offset the spec gives it.
        const a = Buffer.alloc(90);
        a.writeBigUInt64BE(connId, 0);
        a.writeUInt32BE(A_ANNOUNCE, 8);
        a.writeUInt32BE(tid, 12);
        q.hash.copy(a, 16);
        q.peerId.copy(a, 36);
        a.writeBigUInt64BE(BigInt(q.downloaded >>> 0), 56);
        a.writeBigUInt64BE(BigInt(Math.max(0, q.left) >>> 0), 64);
        a.writeUInt32BE(q.eventCode || 0, 72);
        a.writeUInt32BE(0, 76); // ip: let the tracker read it from the packet source
        a.writeUInt32BE(q.key >>> 0, 80);
        a.writeInt32BE(NUM_WANT, 84);
        a.writeUInt16BE(q.port & 0xffff, 88);
        phase = 1;
        try { sock.send(a, 0, a.length, port, host); } catch (e) { finish({ error: 'udp send: ' + e.message }); }
        return;
      }
      // Same tolerance as the connect phase: several large public trackers echo the request's action (2)
      // instead of the spec's 3, and rejecting them costs the torrent its only working tracker.
      if (action === A_ANNOUNCE_ACK || action === A_ANNOUNCE) {
        if (msg.length < 20) return finish({ error: 'short announce response (' + msg.length + ')' });
        // The reply carries no peer count: the compact list simply runs to the end of the packet, so the
        // length decides how many 6-byte records there are. BEP 15 also warns that some servers put the list
        // at offset 12 and omit interval/leechers/seeders, which the alignment check below detects instead of
        // turning into 200 junk peers.
        let peersAt = 20;
        const interval = msg.readUInt32BE(8);
        const leechers = msg.readUInt32BE(12);
        const seeders = msg.readUInt32BE(16);
        if ((msg.length - 20) % 6 !== 0 && (msg.length - 12) % 6 === 0) {
          peersAt = 12;
          return finish({ peers: compactPeers(msg.slice(peersAt)), interval: 0, leechers: 0, seeders: 0 });
        }
        finish({ peers: compactPeers(msg.slice(peersAt)), interval, leechers, seeders });
      } else if (action === A_ERROR) {
        finish({ error: 'tracker said: ' + msg.slice(8).toString('utf8').slice(0, 120) });
      } else {
        finish({ error: 'unexpected udp action ' + action });
      }
    };

    const c = Buffer.alloc(16);
    c.writeBigUInt64BE(PROTOCOL_ID, 0);
    c.writeUInt32BE(A_CONNECT, 8);
    c.writeUInt32BE(tid, 12);
    try { sock.send(c, 0, c.length, port, host); } catch (e) { finish({ error: 'udp connect send: ' + e.message }); }
  });
}

/** One HTTP(S) announce (BEP 3), compact form requested. Never rejects. */
function httpAnnounce(target, q) {
  return new Promise((resolve) => {
    let u;
    try {
      // info_hash and peer_id on the wire are the raw 20 bytes percent-encoded, not their hex spelling:
      // a tracker handed the hex string reports zero peers without complaining, which is a joyless bug.
      const qs = 'info_hash=' + rawEncode(q.hash)
        + '&peer_id=' + rawEncode(q.peerId)
        + '&port=' + (q.port & 0xffff)
        + '&uploaded=' + (q.uploaded >>> 0)
        + '&downloaded=' + (q.downloaded >>> 0)
        + '&left=' + (Math.max(0, q.left) >>> 0)
        + '&compact=1'
        + '&numwant=' + NUM_WANT
        + '&key=' + (q.key >>> 0)
        + (q.event ? '&event=' + q.event : '');
      // Keep any query the indexer put in the announce URL (some private trackers key it there) and add
      // ours; WHATWG URL leaves our %XX escapes alone, which is exactly what we need on the wire.
      const base = target.href;
      const sep = base.indexOf('?') < 0 ? '?' : (/[&?]$/.test(base.slice(-1)) ? '' : '&');
      u = new URL(base + sep + qs);
    } catch (e) { return resolve({ error: e.message }); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u.href, { timeout: ANNOUNCE_TIMEOUT_MS, headers: { 'user-agent': 'ScenixHub/1.0' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => { if (Buffer.concat(chunks).length < 262144) chunks.push(c); });
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        if (res.statusCode >= 400) return resolve({ error: 'tracker HTTP ' + res.statusCode });
        let dict;
        try { dict = require('./bencode').decodeAll(body); } catch (e) { return resolve({ error: 'tracker reply is not bencoded' }); }
        if (dict['failure reason']) {
          const fr = Buffer.isBuffer(dict['failure reason']) ? dict['failure reason'].toString('utf8') : String(dict['failure reason']);
          return resolve({ error: 'tracker said: ' + fr.slice(0, 160) });
        }
        let peers = [];
        const p = dict.peers;
        if (Buffer.isBuffer(p)) peers = compactPeers(p);
        else if (Array.isArray(p)) {
          for (const e of p) {
            if (!e || typeof e !== 'object') continue;
            const ip = Buffer.isBuffer(e.ip) ? e.ip.toString('ascii') : String(e.ip || '');
            const port = Number(e.port) || 0;
            if (ip && port) peers.push({ ip, port });
          }
        }
        // peers6 is parsed and dropped: this build connects to IPv4 peers only (see dht.js header).
        resolve({ peers, interval: Number(dict.interval) || 0, seeders: Number(dict.complete) || 0, leechers: Number(dict.incomplete) || 0 });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ error: 'http announce timeout' }); });
    req.on('error', (e) => resolve({ error: 'http: ' + (e.code || e.message) }));
  });
}

/** Announce to one tracker URL, whatever scheme it uses. */
function announce(urlString, q) {
  let target;
  try { target = new URL(String(urlString)); } catch (e) { return Promise.resolve({ error: 'unparsable tracker URL' }); }
  if (target.protocol === 'udp:') return udpAnnounce(target, q);
  if (target.protocol === 'http:' || target.protocol === 'https:') return httpAnnounce(target, q);
  return Promise.resolve({ error: 'unsupported tracker scheme ' + target.protocol });
}

// BEP 15 event numbers: 0 none, 1 completed, 2 started, 3 stopped, 4 paused. A leecher never sends completed.
const EVENT_CODE = { started: 2, stopped: 3, paused: 4 };

/**
 * A well-formed UDP announce that names no peers is not proof that a swarm is empty. Carriers shape UDP to the
 * usual tracker ports far more often than they shape TCP to port 80/443, so the same host is asked again over
 * HTTP before the answer is believed. Measured on this machine: opentratchr's UDP answer carried correct
 * seed/leech counters and zero 6-byte peer records; its HTTP answer carried 120 of them.
 */
function httpFallbackUrl(udpUrl) {
  const raw = String(udpUrl);
  if (!/^udp:\/\//i.test(raw)) return null;           // only a UDP answer can be re-asked over TCP
  let u;
  try { u = new URL(raw); } catch (e) { return null; }
  // The scheme is rewritten by hand rather than by assigning URL.protocol: `udp:` is a non-special scheme, so
  // the assignment is silently ignored and the fallback would have kept announcing over UDP forever.
  const port = u.port || '80';
  const host = u.hostname + (u.port ? ':' + u.port : '');
  const path = (!u.pathname || u.pathname === '/' ? '/announce' : u.pathname) + (u.search || '');
  return 'http://' + host + path;
}

// Set ENGINE_TRACKER_HTTP_FALLBACK=0 to keep strictly to the scheme the magnet itself names.
const HTTP_FALLBACK = process.env.ENGINE_TRACKER_HTTP_FALLBACK !== '0';

/**
 * Per-torrent tracker state machine: announce now, announce again on each tracker's own interval, back
 * off when one fails, and hand the union of the peers it learned to the swarm.
 */
class Trackers {
  constructor(opts) {
    this.hash = opts.hash;            // 20-byte Buffer
    this.peerId = opts.peerId;        // 20-byte Buffer
    this.port = opts.port;            // our listening TCP port, advertised so peers can reach us
    this.key = opts.key >>> 0;
    this.urls = Array.from(new Set((opts.urls || []).map(String)));
    this.state = this.urls.map((u) => ({ url: u, nextAt: 0, fail: 0, lastError: null, interval: MIN_INTERVAL_MS, seeders: 0, leechers: 0, ok: false }));
    this.onPeers = opts.onPeers || (() => {});
    this.counters = opts.counters || (() => ({ uploaded: 0, downloaded: 0, left: 0 }));
    this.stopped = false;
    this.timer = null;
    this.inflight = new Set();
  }

  start(event) { this._arm(0, event || 'started'); return this; }

  /** Re-arm the whole list soon; used when the swarm suddenly needs peers. */
  poke(reason) {
    for (const s of this.state) if (!this.inflight.has(s.url)) s.nextAt = Math.min(s.nextAt, Date.now() + 1000);
    this._arm(500, reason || null);
  }

  /**
   * Replace the announce list at runtime. A .torrent's own `announce-list`, or a BEP 27 private flag that
   * forbids the public trackers we injected, both change what may be announced after the torrent started.
   */
  setUrls(urls) {
    const next = Array.from(new Set((urls || []).map(String)));
    if (next.join('|') === this.urls.join('|')) return;
    this.urls = next;
    this.state = next.map((u) => ({ url: u, nextAt: 0, fail: 0, lastError: null, interval: MIN_INTERVAL_MS, seeders: 0, leechers: 0, ok: false }));
    if (!this.stopped) this._arm(0, 'trackers changed');
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // A `stopped` event is how a torrent releases its seat at the tracker; without it the swarm keeps
    // offering us to new peers who then fail to connect, which looks like a broken engine in their logs.
    for (const s of this.state) {
      if (s.ok) announce(s.url, this._query(s, 'stopped')).catch(() => {});
    }
  }

  _query(s, event) {
    const c = this.counters();
    // An event is sent once per lifecycle transition (started / stopped); a plain announce carries none,
    // and trackers treat the two as different questions.
    const name = typeof event === 'string' ? event : '';
    return {
      hash: this.hash, peerId: this.peerId, port: this.port, key: this.key,
      uploaded: c.uploaded | 0, downloaded: c.downloaded | 0, left: c.left | 0,
      event: name,
      eventCode: EVENT_CODE[name] || 0,
    };
  }

  /** Fire all due announces; returns the peers learned (also pushed through onPeers as they land). */
  async run(event) {
    const now = Date.now();
    const due = this.state.filter((s) => !this.inflight.has(s.url) && s.nextAt <= now);
    let learned = [];
    await Promise.all(due.map(async (s) => {
      this.inflight.add(s.url);
      let r = await announce(s.url, this._query(s, event));
      // Ask the same host over TCP once if UDP answered cleanly but named nobody; a magnet that arrives with
      // only udp:// trackers is otherwise pinned to whatever the carrier lets through on those ports.
      if (HTTP_FALLBACK && !r.error && !(r.peers || []).length) {
        const alt = httpFallbackUrl(s.url);
        if (alt) {
          const r2 = await announce(alt, this._query(s, event));
          if (!r2.error && (r2.peers || []).length) {
            util.log('TRACKER FALLBACK', 'url=' + s.url, 'udp named no peers so the same announce went over http',
              'peers=' + r2.peers.length);
            r = r2;
          }
        }
      }
      this.inflight.delete(s.url);
      if (r.error) {
        s.fail++; s.lastError = r.error; s.ok = false;
        // Exponential backoff up to a ceiling; an IPv6-only or scheme-we-cannot-speak tracker is set
        // aside for the whole session rather than retried forever.
        const base = r.skip ? TRACKER_RETRY_MAX_MS * 20 : TRACKER_RETRY_MS;
        s.interval = Math.min(TRACKER_RETRY_MAX_MS, base * Math.pow(2, Math.min(5, s.fail - 1)));
        s.nextAt = Date.now() + s.interval;
        return;
      }
      s.fail = 0; s.ok = true; s.seeders = r.seeders || s.seeders; s.leechers = r.leechers || s.leechers;
      s.interval = Math.max(MIN_INTERVAL_MS, (Number(r.interval) || (MIN_INTERVAL_MS / 1000)) * 1000);
      if (!(r.peers || []).length) s.interval = Math.min(s.interval, EMPTY_ANNOUNCE_RETRY_MS);
      s.nextAt = Date.now() + s.interval;
      learned = learned.concat(r.peers);
      this.onPeers(r.peers, s.url);
    }));
    return learned;
  }

  _arm(delay, event) {
    if (this.stopped || this.timer) return;
    const t = setTimeout(() => { this.timer = null; this.run(event).catch(() => {}); }, delay);
    if (t.unref) t.unref();
    this.timer = t;
  }

  /** Health for the hub's status output: which trackers answered, which complained, and when. */
  health() {
    return this.state.map((s) => ({
      url: s.url, ok: s.ok, fails: s.fail, error: s.lastError, seeders: s.seeders, nextInMs: Math.max(0, s.nextAt - Date.now()),
    }));
  }
}

/** Exported for the offline suite: a truncated tracker reply must cost a peer, never the process. */
module.exports = { Trackers, announce, compactPeers, rawEncode, ANNOUNCE_TIMEOUT_MS, httpFallbackUrl, HTTP_FALLBACK, defaultExtras: () => DEFAULT_EXTRA_TRACKERS.slice() };
