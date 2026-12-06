'use strict';
/*
 * engines/builtin/swarm.js — the peer pool: who we talk to, how much we ask them for, and what a stalled
 * download does about it.
 *
 * Why this exists: pieces do not arrive by themselves. Someone has to decide how many peers to be
 * connected to, which peer gets asked for which block, when to give up on a peer that is too slow, and
 * when to stop asking for more bytes than the swarm can actually deliver. Those decisions are the whole
 * difference between "starts in two seconds" and "buffers twice a minute", and they belong in one file
 * because they trade against each other.
 *
 * The two knobs that matter most, and why they are capped rather than maximal:
 *  - Connection target 55, fallback 35 (stremio-server's btMaxConnections / its floor). Below ~30 peers
 *    a public torrent rarely has enough unchoked seeds to hold 5 Mbps; past ~60 the handshakes and
 *    keepalives cost more than the marginal peer earns on a home upload.
 *  - Download soft cap 2.62 MB/s (≈21 Mbps) and hard cap 3.67 MB/s (≈29 Mbps), again matching the
 *    numbers that engine ships with. Saturating a swarm is not free: a torrent with four seeders and a
 *    rare piece collapses when one leecher drains every block of it at once, so past the soft cap the
 *    rarest-first term starts competing with sequential order, and the hard cap keeps three concurrent
 *    torrents from starving each other instead of fighting for the same pipe.
 *
 * Piece *order* is not decided here — enginefs.js owns it, because only it knows where in which file a
 * viewer is sitting. This file asks "what next, from this peer" and gets an answer.
 */

const util = require('./util');
const peerwire = require('./peerwire');
const pex = require('./pex.js');

const BLOCK = peerwire.BLOCK_LEN;

// stremio-server's defaults: btMaxConnections 55 with a fallback of 35. Same reason here — see header.
const MAX_CONNECTIONS = util.num('ENGINE_MAX_CONNECTIONS', 55, 4, 512);
const MIN_CONNECTIONS = util.num('ENGINE_MIN_CONNECTIONS', 35, 2, MAX_CONNECTIONS);
// How long a peer may hold open after taking blocks without ever returning one.
const SILENT_REQUESTS = util.num('ENGINE_SILENT_REQUESTS', 8, 1, 64);
// Minimum gap between "we have nobody left" re-announces for one torrent.
const THIN_REANNOUNCE_MS = util.num('ENGINE_THIN_REANNOUNCE_MS', 30000, 5000, 600000);
// How long outbound dials stop after a peer dies over a process-wide descriptor shortage.
const FD_BACKOFF_MS = util.num('ENGINE_FD_BACKOFF_MS', 10000, 1000, 120000);
// BEP 11 says a PEX message must not go out more than once a minute. The feature ships switched off, and the
// reason is measured rather than stylistic: across four 80-second samples on two live swarms it produced
// `found_pex=0` every time — not one address we did not already have from tracker+DHT (`found_tracker` 179-362,
// `found_dht` 51-110), while the dial budget had already emptied the candidate queue (`cand=0` by t=40-60 s).
// The constraint on this box is reachability of the addresses we already hold, not supply of new ones, so the
// extra traffic buys nothing until something changes it. ENGINE_PEX=on turns it on for experimentation.
const PEX_ON = process.env.ENGINE_PEX === 'on';
const PEX_INTERVAL_MS = util.num('ENGINE_PEX_INTERVAL_MS', 60000, 15000, 900000);
// Public trackers offer the same dead addresses back on every announce; without this the engine re-dials them
// forever, paying a socket and a peer slot each time. A slow handshake alone does not set it — one measured run
// with a ban on first failure lost the Debian swarm's good peers and took the head read from 1.5 s to 12.8 s.
// An address is set aside only after two handshakes in a row went unanswered, or immediately when TCP itself
// refused it. TTL stays short because carrier-grade NAT puts many real peers behind one address.
const BAD_ADDR_TTL_MS = util.num('ENGINE_BAD_ADDRESS_TTL_MS', 300000, 30000, 86400000);
const BAD_ADDR_MAX = util.num('ENGINE_BAD_ADDRESS_CACHE', 2000, 50, 50000);
const BAD_ADDR_STRIKES = util.num('ENGINE_BAD_ADDRESS_STRIKES', 2, 1, 10);
// A connect that failed at the TCP level says something about the address itself, unlike one that connected and
// then stayed quiet.
const HARD_CONNECT_ERRORS = /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL|ENETDOWN|ETIMEDOUT/;
// A peer we have connected to but heard nothing useful from for this long is replaced: it occupies one
// of the slots above, which is the scarce resource on a cold torrent.
const DEAD_PEER_MS = util.num('ENGINE_DEAD_PEER_MS', 45000, 5000, 600000);
// Unchoke rotation (upload side). Our own upload is small, but two profiles watching one season pack is
// exactly the case where the hub is the best source for one of them, so the policy has to be real.
const UNCHOKE_INTERVAL_MS = util.num('ENGINE_UNCHOKE_INTERVAL_MS', 10000, 2000, 120000);
const UPLOAD_SLOTS = util.num('ENGINE_UPLOAD_SLOTS', 4, 1, 32);
const OPTIMISTIC_MS = util.num('ENGINE_OPTIMISTIC_UNCHOKE_MS', 30000, 5000, 600000);
// Soft/hard download caps in bytes per second; 0 disables the cap entirely.
const SOFT_CAP_BPS = util.num('ENGINE_RATE_SOFT_BPS', 2621440, 0, 1 << 28);
const HARD_CAP_BPS = util.num('ENGINE_RATE_HARD_BPS', 3670016, 0, 1 << 28);
const RATE_WINDOW_MS = 250;
// When only this many pieces are still wanted by a live stream, let a second peer duplicate an
// outstanding block (endgame). It is what stops one slow peer from holding up the last few blocks of the
// window the player is about to run out of.
const ENDGAME_PIECES = util.num('ENGINE_ENDGAME_PIECES', 6, 1, 512);
// Upper bound on how far the picker scans the wanted list for one peer, per call: with 20k-piece season
// packs an unbounded scan turns into CPU burn during playback. It is wide enough that a peer which lacks
// the top of the queue still gets pointed at something it can serve — the wanted list is window-bounded
// (a 32 MB play-ahead at a 2 MB piece length is sixteen entries), so this limit only binds when the head
// of the queue is already claimed by faster peers.
const SCAN_LIMIT = 512;

class PartialPiece {
  /** A piece being assembled from 16 KiB blocks. `missing` is the set of not-yet-filled block offsets. */
  constructor(size) {
    this.buf = Buffer.allocUnsafe(size);
    this.size = size;
    this.missing = new Set();
    this.assigned = new Map(); // block offset -> { peer, at }
    const full = Math.floor(size / BLOCK);
    for (let b = 0; b < full; b++) this.missing.add(b * BLOCK);
    if (size % BLOCK) this.missing.add(full * BLOCK); // short tail block of the last piece
  }
  complete() { return this.missing.size === 0; }
}

class Swarm {
  /**
   * @param t torrent object from enginefs: supplies map/store/hash plus the selection callbacks
   *          (pickNext, noteDelivered, wantedCount, onPieceVerified, counters).
   */
  constructor(t) {
    this.t = t;
    this.peers = new Map();      // 'ip:port' -> Peer
    this.candidates = [];        // [{ip,port,source,at}] learned from trackers/DHT/PEX hints
    this.stopped = true;
    this.partials = new Map();   // piece index -> PartialPiece
    this.downloaded = 0;         // bytes verified+received this session
    this.uploaded = 0;
    this.rate = 0;               // smoothed B/s for status output
    this._rateWindowBytes = 0;
    this._budget = SOFT_CAP_BPS ? Math.max(BLOCK, Math.floor(SOFT_CAP_BPS * RATE_WINDOW_MS / 1000)) : Infinity;
    this.timers = [];
    this.lastOptimistic = 0;
    // Declared up front rather than created on first use: health() is spread into the status record the hub
    // polls, and a field that reads `undefined` until some event happens is a shape the reader has to guess at —
    // gateway.prepare's warm-budget rule keys off exactly these numbers.
    this.stats = {
      attempted: 0, handshakeOk: 0, rejectedBadHandshake: 0,
      // Torrent-lifetime request/block totals. The per-connection reqOut/pieceIn die with each connection, which
      // made two live samples print reqOut=0 pieceIn=0 on a swarm that had moved 27 MiB.
      requestsSent: 0, blocksReceived: 0, rejectsSeen: 0,
      // Same reasoning for the peer-exchange counters, which are only written when ENGINE_PEX=on: a status
      // record whose field list depends on configuration is harder to read than one that is always complete.
      pexRounds: 0, pexSent: 0, pexDroppedSeen: 0,
    };
    this._lastPoke = 0;                // last thin-swarm re-announce, so the trackers are not hammered
    // Outbound dials are paused only while the process is short of descriptors; an unset field here reads
    // as `Date.now() >= undefined` — false — and the swarm then sits on its candidate list dialling nothing,
    // which is indistinguishable from a dead tracker from the outside.
    this._fdPauseUntil = 0;
    this.badAddr = new Map();         // ip -> instant it may be tried again, set by repeated handshake silence
    this.badStrikes = new Map();      // ip -> count of connections that never completed a handshake
  }

  start() {
    if (!this.stopped) return this;
    this.stopped = false;
    this._every(1000, () => this._tick());
    this._every(250, () => this._refillBudget());
    this._every(UNCHOKE_INTERVAL_MS, () => this._rotateUploads());
    if (PEX_ON) this._every(PEX_INTERVAL_MS, () => this._sendPex());
    return this;
  }

  stop(reason) {
    this.stopped = true;
    for (const tm of this.timers) clearInterval(tm);
    this.timers = [];
    for (const [, p] of this.peers) p.destroy(reason || 'engine closed torrent');
    this.peers.clear();
    this.partials.clear();
  }

  _every(ms, fn) {
    const t = setInterval(fn, ms);
    if (t.unref) t.unref();
    this.timers.push(t);
  }

  /** Learn peers from trackers/DHT. De-duplicated against who we are already talking to. */
  addPeers(list, source) {
    const src = source || '?';
    const have = new Set(this.peers.keys());
    const want = new Set(this.candidates.map((c) => c.ip + ':' + c.port));
    let added = 0;
    for (const p of (list || [])) {
      if (!p || !p.ip || !p.port) continue;
      if (p.ip === '127.0.0.1' || p.ip.startsWith('127.')) continue;
      const k = p.ip + ':' + p.port;
      if (have.has(k) || want.has(k)) continue;
      if (this._isBad(p.ip)) { this.stats.skipped_bad = (this.stats.skipped_bad || 0) + 1; continue; }
      this.candidates.push({ ip: p.ip, port: p.port, source: src, at: Date.now() });
      added++;
    }
    // Keep the queue bounded: a tracker can hand us 250 addresses and most will be unreachable.
    if (this.candidates.length > MAX_CONNECTIONS * 6) {
      this.candidates.sort((a, b) => b.at - a.at);
      this.candidates.length = MAX_CONNECTIONS * 6;
    }
    if (added) {
      // Counting where peers came from is the only way to tell "discovery is broken" from "this swarm is
      // empty", which is the difference between a bug in this file and a dead torrent.
      this.stats['found_' + src] = (this.stats['found_' + src] || 0) + added;
      util.log('PEERS LEARNED', 'hash=' + String(this.t.hash || '').slice(0, 12), 'src=' + src,
        'new=' + added, 'offered=' + ((list || []).length), 'queue=' + this.candidates.length);
    }
    return added;
  }

  liveCount() { return this.peers.size; }

  /** Seeds/leeches for the hub's status line: peers whose have-set covers every piece of this torrent. */
  seedersConnected() {
    if (!this.t.map) return 0;
    const n = this.t.map.pieceCount;
    let s = 0;
    // Whole bytes must be all-ones and only the last byte's unused bits may be zero: comparing per bit
    // costs a hundred thousand iterations per status poll on a big pack, and this number is only ever
    // shown to an operator.
    for (const [, p] of this.peers) {
      if (!p.bitfield) continue;
      let all = true;
      for (let i = 0; i < n; i++) {
        const b = i >> 3;
        if (b >= p.bitfield.length) { all = false; break; }
        if (!(p.bitfield[b] & (0x80 >> (i & 7)))) { all = false; break; }
      }
      if (all) s++;
    }
    return s;
  }

  /* ---------------- connection management ---------------- */

  _tick() {
    if (this.stopped) return;
    const target = this.t.wantedCount() > 0 ? MAX_CONNECTIONS : MIN_CONNECTIONS;
    // Dial out in small steps rather than all at once: 55 simultaneous handshakes on a home router
    // mostly time out, and the ones that survive are the peers we needed anyway.
    let dialed = 0;
    // While the process is short of file descriptors every further connect answers the same way, and dialing
    // into that is how one torrent's churn turns into an engine that cannot accept a hub read at all. One
    // observed live run ended exactly that way: the HTTP server stayed up in form but nothing could be served.
    while (Date.now() >= this._fdPauseUntil
      && this.peers.size < target && this.candidates.length && dialed < 8) {
      const c = this.candidates.shift();
      // A tracker that offers back an address that never completed a handshake is not giving us a new peer.
      if (this._isBad(c.ip)) { this.stats.skipped_bad = (this.stats.skipped_bad || 0) + 1; continue; }
      this._dial(c);
      dialed++;
    }
    // Drop candidates that went stale before we got to them; a peer learned an hour ago is usually gone.
    const cutoff = Date.now() - 10 * 60e3;
    this.candidates = this.candidates.filter((c) => c.at > cutoff);
    // Ran out of addresses to try: the tracker's own interval (Debian publishes 900 s) must not be obeyed
    // literally here, because a copy with nobody connected is a copy that will never serve a byte. The poke
    // still goes through trackers.js, which keeps any single tracker from being asked twice inside its
    // window; this only decides when it is worth asking again at all.
    if (!this.candidates.length && this.peers.size < MIN_CONNECTIONS / 3 && this.t.trackersClient
      && Date.now() - this._lastPoke > THIN_REANNOUNCE_MS) {
      this._lastPoke = Date.now();
      this.t.trackersClient.poke('swarm thin');
    }
    // Below a third of the minimum connection count there is no waiting for an unchoke round: ask anyway and
    // let the peers that object close the link, since a copy with two peers has nothing to lose.
    const thin = this.peers.size < Math.max(4, Math.floor(MIN_CONNECTIONS / 2));
    for (const [, p] of this.peers) {
      p.allowChokedRequests = thin;
      if (!p.handshakeDone && Date.now() - p.createdAt > peerwire.CONNECT_TIMEOUT_MS + peerwire.HANDSHAKE_TIMEOUT_MS) p.destroy('handshake slow');
      else if (p.handshakeDone && !p.downloadedBytes && Date.now() - p.createdAt > DEAD_PEER_MS
        && (p.inflight === 0 || (p.reqOut || 0) >= SILENT_REQUESTS)) p.destroy('answered no requests');
      else if (p.sinceTimeouts > 24) p.destroy('stalled requests');
      p.sweepRequests();
      this._fillPeer(p);
    }
    this._rateWindowBytes = 0;
    this.rate = this.rate * 0.75 + (this._lastRateBytes || 0) * 4 * 0.25; // bytes in the last second × 4, EMA
    this._lastRateBytes = 0;
  }

  _dial(c) {
    const peer = this._makePeer(c.ip, c.port);
    peer.connect();
  }

  /**
   * Build the peer object and wire the protocol callbacks to this swarm. Shared by outbound dials and
   * inbound connections so an accepted peer gets exactly the same treatment (and the same slot cost).
   */
  _makePeer(ip, port) {
    this.stats.attempted++;
    const t = this.t;
    const peer = new peerwire.Peer({
      ip, port, hash: t.hashBuf, peerId: t.peerId,
      reserved: t.reservedIn(),
      handlers: {
        onReady: (p) => this._onReady(p),
        onExtended: (p) => { this.stats.extSeen = (this.stats.extSeen || 0) + 1; },
        onPex: (p, dict) => this._onPex(p, dict),

        onBitfield: (p) => this._onBitfield(p),
        onHave: (p, i) => this._onHave(p, i),
        onPiece: (p, index, begin, buf, expected) => this._onPiece(p, index, begin, buf, expected),
        onRequest: (p, index, begin, len) => this._onRequest(p, index, begin, len),
        onReject: () => { this.stats.rejectsSeen = (this.stats.rejectsSeen || 0) + 1; },
        onUnchoke: (p) => this._fillPeer(p),
        onChoke: () => {},
        onExpired: (p, rec) => this._onExpired(p, rec),
        onMetadata: (p, index, totalSize) => {
          this.stats.metaMsgs = (this.stats.metaMsgs || 0) + 1;
          return t.onMetadata(p, index, totalSize);
        },
        onDead: (p, why) => this._onDead(p, why),
      },
    });
    peer.createdAt = Date.now();
    // Metadata is the thing a magnet copy needs first: ask for it before any piece selection happens.
    if (t.wantMetadataOnPeers) peer.wantMetadata(t.metadataSize);
    // Peer exchange is off for a private swarm by BEP 27: its announce list is authoritative, and handing
    // its peers to strangers is the leak that rule exists to stop.
    if (PEX_ON && !t.privateSwarm) peer.wantPex(true);
    this.peers.set(peer.key(), peer);
    return peer;
  }

  /**
   * Adopt a peer that dialed us. Inbound connections are worth taking: a hub that announces a port it
   * listens on gets dialed by peers who cannot be reached themselves, which is most of a residential
   * swarm. They cost the same slot as an outbound peer, so they are refused past the connection cap.
   */
  accept(ip, port, socket, preReadBuf) {
    if (this.peers.size >= MAX_CONNECTIONS) { try { socket.destroy(); } catch (e) { /* gone */ } return null; }
    const peer = this._makePeer(ip, port);
    peer.attach(socket);
    if (preReadBuf && preReadBuf.length) peer._onData(preReadBuf);
    return peer;
  }

  _onReady(p) {
    this.stats.handshakeOk++;
    p.createdAt = Date.now();
    // BEP 3 says the bitfield goes out as soon as possible, and clients behave differently about a peer that
    // withholds it: some will not send their own until ours arrives, which looks exactly like a swarm of
    // handshaked-but-silent peers. So send it even when we have verified nothing — an all-zero field is a true
    // statement about a cold copy, and a resume-restored one carries a lot of information to trade.
    // A magnet copy has no piece count to describe yet, and a bitfield whose length does not match the peer's
    // own piece count is a protocol error they answer by hanging up — measured: sending a placeholder field
    // before metadata cut the same torrent's throughput from 85 MB in 60 s to nothing at all, because every
    // handshaked peer closed on us. So say nothing until the map exists; after that, say everything we have.
    if (!this.t.map || !this.t.store) return;
    p.sendBitfield(Buffer.from(this.t.store.have));
  }

  _onBitfield(p) {
    this._updateInterest(p);
    this._fillPeer(p);
  }

  _onHave(p, i) {
    // A peer gaining the exact piece a viewer is waiting for is the common case on a live torrent.
    if (this.t.isWantedPiece(i)) this._updateInterest(p);
    this._fillPeer(p);
  }

  _updateInterest(p) {
    if (!p.bitfield) return;
    const wanted = this.t.anyWantedIn(p.bitfield);
    if (wanted) p.interested(); else p.notInterested();
  }

  /** Set an address aside; it is the same one every announce will offer back to us. */
  _markBad(ip) {
    if (!ip) return;
    this.badStrikes.delete(ip);
    if (this.badAddr.size > BAD_ADDR_MAX) {
      const now = Date.now();
      for (const [k, until] of this.badAddr) if (until <= now) this.badAddr.delete(k);
      if (this.badAddr.size > BAD_ADDR_MAX) this.badAddr.clear();   // nothing expired: start the list over
    }
    this.badAddr.set(ip, Date.now() + BAD_ADDR_TTL_MS);
  }

  _isBad(ip) {
    const until = this.badAddr.get(ip);
    if (until === undefined) return false;
    if (until <= Date.now()) { this.badAddr.delete(ip); return false; }
    return true;
  }

  _onDead(p, why) {
    const reason = String(why || '');
    // Nothing completed the BitTorrent handshake on this socket. On a public swarm that is not bad luck but a
    // property of the address: endpoints that stopped existing, scanners, and hosts that accept any TCP
    // connection and then say nothing. Re-dialling them is what filled the peer table with silence.
    if (!p.handshakeDone) {
      const n = (this.badStrikes.get(p.ip) || 0) + 1;
      this.badStrikes.set(p.ip, n);
      if (n >= BAD_ADDR_STRIKES || HARD_CONNECT_ERRORS.test(reason)) this._markBad(p.ip);
    } else {
      // This address has spoken BitTorrent before, so a later silence is not evidence about the address.
      this.badStrikes.delete(p.ip);
    }
    if (/EMFILE|ENFILE/.test(reason)) {
      if (!this._fdPauseUntil || Date.now() > this._fdPauseUntil) {
        util.log('FD PRESSURE', 'hash=' + (this.t.hashBuf ? this.t.hashBuf.toString('hex').slice(0, 12) : '?'),
          'stopping outbound dials for',
          FD_BACKOFF_MS + 'ms', reason);
      }
      this._fdPauseUntil = Date.now() + FD_BACKOFF_MS;
    }
    // A peer that vanished within ten seconds of the handshake, or that never even answered the extension
    // handshake, is the interesting population: it means our side of the wire is what they objected to.
    if (!(p.extIn > 0) || Date.now() - (p.readyAt || 0) < 10000) {
      util.log('PEER GONE', 'ip=' + (p.ip || '?') + ':' + (p.port || 0), 'why=' + (why || 'closed'),
        'livedMs=' + (Date.now() - (p.readyAt || Date.now())), 'extIn=' + (p.extIn || 0),
        'metaIn=' + (p.metaIn || 0), 'choke=' + (p.choked ? 1 : 0) + '/' + (p.peerInterested ? 'int' : '-'));
    }
    if (this.peers.get(p.key()) === p) this.peers.delete(p.key());
    // Give back everything this peer was mid-way through fetching, so another one can take it over
    // instead of the piece stalling until its own timeout.
    for (const [index, part] of this.partials) {
      for (const [begin, rec] of part.assigned) {
        if (rec.peer === p) {
          part.assigned.delete(begin);
          if (!part.missing.has(begin)) part.missing.add(begin);
        }
      }
      if (!part.complete() && part.missing.size === 0) this.verifyAndStore(index);
    }
    void why;
  }

  _onExpired(p, rec) {
    const part = this.partials.get(rec.index);
    if (!part) return;
    const a = part.assigned.get(rec.begin);
    if (a && a.peer === p) {
      part.assigned.delete(rec.begin);
      if (!part.missing.has(rec.begin)) part.missing.add(rec.begin);
    }
  }

  /* ---------------- request scheduling ---------------- */

  _refillBudget() {
    if (!SOFT_CAP_BPS) { this._budget = Infinity; return; }
    // The hard cap is the per-process ceiling; with more than one torrent live each gets its share, so a
    // background download cannot starve the film someone is watching.
    const live = Math.max(1, this.t.engine ? this.t.engine.liveSwarmCount() : 1);
    const cap = (HARD_CAP_BPS || SOFT_CAP_BPS) / live;
    const floor = Math.min(SOFT_CAP_BPS || cap, cap);
    this._budget = Math.max(BLOCK, Math.floor(floor * RATE_WINDOW_MS / 1000));
  }

  _allow(bytes) {
    if (!isFinite(this._budget)) return true;
    if (this._budget < bytes) return false;
    this._budget -= bytes;
    return true;
  }

  _fillPeer(p) {
    // Before metadata lands there is no map and nothing to request; peers exist only to trade metadata.
    if (!this.t.map || !this.t.store) return;
    if (this.stopped || p.dead || !p.handshakeDone || !p.bitfield) return;
    // BEP 3: a peer uploads to us only after we say INTERESTED, and it only sends UNCHOKE in response to
    // that. Filling requests on `onUnchoke` alone deadlocks the connection — nothing arrives, so we never
    // declare interest, so they never unchoke, so no piece ever lands.
    if (!p.amInterested) p.interested();
    // Under BEP 6 a fast-capable peer answers REQUESTs while it still has us choked, so waiting for UNCHOKE
    // here would idle the whole connection for tens of seconds on a healthy swarm. Only a peer without the
    // fast extension can be asked once it unchokes, since it would otherwise drop the request.
    if (p.peerChoked && p.rejected > peerwire.MAX_REJECTS_WHILE_CHOKED && !(p.ext && p.ext.fast)) return;
    let guard = 0;
    let assigned = 0;
    while (p.inflight < p.maxInflight && guard++ < 32) {
      const got = this._assignOne(p);
      if (!got) break;
      if (!this._allow(got.length)) { this._unassign(got); break; }
      if (!p.requestPiece(got.index, got.begin, got.length)) { this._unassign(got); break; }
      this.stats.requestsSent = (this.stats.requestsSent || 0) + 1;
      assigned++;
    }
    // With nothing left this peer can give, saying NOT_INTERESTED stops it from spending an unchoke slot on
    // us and is also honest about a swarm where we already hold everything it has.
    if (!assigned && !p.inflight && p.amInterested) p.notInterested();
  }

  _unassign(got) {
    const part = this.partials.get(got.index);
    if (part) { part.assigned.delete(got.begin); if (!part.missing.has(got.begin)) part.missing.add(got.begin); }
  }

  /** Ask the torrent's picker for the next piece this peer can serve, then claim a block of it. */
  _assignOne(p) {
    const t = this.t;
    const list = t.wantedQueue();
    if (!list.length) return null;
    const endgame = list.length <= ENDGAME_PIECES * Math.max(1, this.peers.size / 2);
    let scanned = 0;
    for (const item of list) {
      if (scanned++ > SCAN_LIMIT) return null;
      const index = item.index;
      if (t.store.has(index)) continue;
      if (!peerwireHas(p, index)) continue;
      let part = this.partials.get(index);
      if (!part) {
        part = new PartialPiece(t.map.lenOfPiece(index));
        this.partials.set(index, part);
      }
      // Pick an unclaimed missing block first; in endgame also allow a duplicate of one already being
      // fetched, which is how the last blocks of a window arrive from three peers instead of one.
      let begin = -1;
      for (const b of part.missing) {
        const a = part.assigned.get(b);
        if (!a) { begin = b; break; }
        if (endgame && Date.now() - a.at > peerwire.REQUEST_TIMEOUT_MS / 2 && a.peer !== p) { begin = b; break; }
      }
      if (begin < 0) continue;
      const length = Math.min(BLOCK, part.size - begin);
      part.assigned.set(begin, { peer: p, at: Date.now() });
      // A piece nobody has asked about for a while must not sit half-fetched forever: stamp it so the
      // picker can deprioritise it if the viewer has moved on.
      part.touchedAt = Date.now();
      part.priority = item.priority;
      return { index, begin, length };
    }
    return null;
  }

  _onPiece(p, index, begin, buf, expected) {
    this.downloaded += buf.length;
    this.stats.blocksReceived = (this.stats.blocksReceived || 0) + 1;
    this._lastRateBytes = (this._lastRateBytes || 0) + buf.length;
    const t = this.t;
    if (!t.map || index >= t.map.pieceCount) return;
    if (t.store.has(index)) return; // duplicate arrival after we verified it elsewhere: drop, no harm
    let part = this.partials.get(index);
    if (!part) {
      // An unsolicited block (a peer that pushed, or a re-send after our own timeout): accept it rather
      // than disconnecting; it costs a buffer and may be the only copy of that piece in the swarm.
      part = new PartialPiece(t.map.lenOfPiece(index));
      this.partials.set(index, part);
    }
    const len = Math.min(buf.length, part.size - begin);
    if (len <= 0 || begin >= part.size) return;
    buf.copy(part.buf, begin, 0, len);
    part.missing.delete(begin);
    part.assigned.delete(begin);
    if (part.complete()) this.verifyAndStore(index);
    p.rate = (p.rate || 0) * 0.8 + (this.downloaded - (p._mark || 0));
    p._mark = this.downloaded;
    this._fillPeer(p);
  }

  /** sha1 check, then hand the verified piece to the torrent for storage and wake any waiting reader. */
  verifyAndStore(index) {
    const part = this.partials.get(index);
    if (!part) return false;
    const t = this.t;
    if (t.verify(index, part.buf)) {
      this.partials.delete(index);
      t.onPieceVerified(index, part.buf);
      return true;
    }
    // A hash mismatch is a bad peer (or a bad web seed), not a bad plan: throw the work away and let
    // someone else supply it.
    this.partials.delete(index);
    t.noteBadPiece(index);
    return false;
  }

  /**
   * Take a contiguous span of the torrent's byte stream from a non-peer source (a web seed) and run it
   * through the same assembly and verification path as peer blocks. Merging with half-fetched pieces is
   * the point: a web seed that answers for the gap one slow peer left must not discard the blocks that
   * peer already paid for.
   */
  fillSpan(torrentStart, body) {
    if (!this.t.map || !this.t.store) return 0;
    const map = this.t.map;
    const bodyEnd = torrentStart + body.length;
    let stored = 0;
    for (const p of map.piecesForRange(torrentStart, bodyEnd)) {
      if (this.t.store.has(p.index)) continue;
      let part = this.partials.get(p.index);
      if (!part) { part = new PartialPiece(map.lenOfPiece(p.index)); this.partials.set(p.index, part); }
      const a = Math.max(p.start, torrentStart);
      const b = Math.min(p.end, bodyEnd);
      if (b <= a) continue;
      body.copy(part.buf, a - p.start, a - torrentStart, b - torrentStart);
      // Only whole blocks count as filled: a half-covered block still needs its owner, and claiming it
      // early is how a piece ends up assembled out of overlapping lies and fails its sha1 forever.
      for (let bs = 0; bs < part.size; bs += BLOCK) {
        const blen = Math.min(BLOCK, part.size - bs);
        if (a - p.start <= bs && bs + blen <= b - p.start) { part.missing.delete(bs); part.assigned.delete(bs); }
      }
      if (part.complete()) { this.verifyAndStore(p.index); stored++; } else { part.touchedAt = Date.now(); }
    }
    return stored;
  }

  /* ---------------- BEP 11 peer exchange ---------------- */

  _pexAllowed() { return PEX_ON && !this.t.privateSwarm && !this.stopped && !this.dead; }

  /**
   * Tell every ut_pex-capable peer who else we know. The list is deliberately small — BEP 11 caps a message
   * at 50 added peers and a peer that receives more tends to discard it whole — and it excludes the recipient's
   * own address so a swarm does not bounce an endpoint back at itself.
   */
  _sendPex() {
    if (!this._pexAllowed()) return 0;
    const known = [];
    for (const p of this.peers.values()) if (p.handshakeDone) known.push({ ip: p.ip, port: p.port });
    for (const c of this.candidates) known.push({ ip: c.ip, port: c.port });
    let sent = 0;
    for (const p of this.peers.values()) {
      if (!p.utPex) continue;
      try { if (p.sendPex(pex.encodeAdded(known.filter((x) => x.ip !== p.ip)))) sent++; }
      catch (e) { /* one peer's list must not cost the others theirs */ }
    }
    if (sent) this.stats.pexSent = (this.stats.pexSent || 0) + sent;
    return sent;
  }

  /**
   * Consume a peer's exchange. Addresses land in the same candidate queue as tracker and DHT answers, so they
   * pass the same bad-address strikes and the same dial budget; `dropped` only retires idle connections, since
   * killing one that is mid-transfer punishes both ends for somebody else's routing-table snapshot.
   */
  _onPex(p, dict) {
    if (!this._pexAllowed() || !dict) return 0;
    let msg;
    try { msg = pex.decode(dict); } catch (e) { return 0; }
    const added = this.addPeers(msg.added, 'pex');
    this.stats.pexRounds = (this.stats.pexRounds || 0) + 1;
    if (msg.dropped.length) {
      // Advisory only, and deliberately so: acting on it thinning the pool was measured, not theorised. With
      // `dropped` honoured, a movie swarm's connections decayed 54 -> 2 in 80 s while the same arm without it
      // sat at 24, and the torrent verified 0.0 MiB against 72.0 MiB. Somebody else's routing-table snapshot
      // is not evidence that *our* link is dead — our own idle and handshake-strike rules already decide that.
      this.stats.pexDroppedSeen = (this.stats.pexDroppedSeen || 0) + msg.dropped.length;
    }
    return added;
  }

  /* ---------------- upload side ---------------- */

  _onRequest(p, index, begin, len) {
    if (!this.t.map || index >= this.t.map.pieceCount || len > 128 * 1024) { p.sendPiece(index, begin, Buffer.alloc(0)); return; }
    const start = index * this.t.map.pieceLen + begin;
    const buf = this.t.store.read(start, Math.min(start + len, this.t.map.totalLength));
    if (!buf || !buf.length) { p.sendPiece(index, begin, Buffer.alloc(0)); return; } // "not found": empty piece
    p.sendPiece(index, begin, buf);
    this.uploaded += buf.length;
  }

  /**
   * Rotate who we unchoke, so uploads go to the peers that return the favour and one lucky peer does not
   * hold every slot. Four slots plus an optimistic rotation is the standard shape; our own download
   * behaviour depends on the other side running the same rule.
   */
  _rotateUploads() {
    if (this.stopped) return;
    const interested = [];
    for (const [, p] of this.peers) if (p.peerInterested && !p.dead) interested.push(p);
    interested.sort((a, b) => (b.uploadedBytes - a.uploadedBytes));
    let slots = UPLOAD_SLOTS;
    for (const p of interested) {
      if (slots > 0) { p.unchoke(); slots--; } else if (!p.amChoking) p.choke();
    }
    if (Date.now() - this.lastOptimistic > OPTIMISTIC_MS) {
      this.lastOptimistic = Date.now();
      const rest = interested.filter((p) => p.amChoking);
      if (rest.length) rest[Math.floor(Math.random() * rest.length)].unchoke();
    }
    for (const [, p] of this.peers) if (!p.peerInterested && !p.amChoking) p.choke();
  }

  health() {
    // Who is actually able to give us bytes. A swarm with 20 connections and 0 unchoked peers is a choking
    // problem; 20 unchoked and 0 requests sent is a chooser problem; requests out and no pieces back means
    // the peers are lying about what they hold. Those three states need different fixes.
    let unchoked = 0, interested = 0, withBitfield = 0, reqOut = 0, pieceIn = 0, rejected = 0;
    for (const p of this.peers.values()) {
      if (!p.peerChoked) unchoked++;
      if (p.amInterested) interested++;
      if (p.bitfield) withBitfield++;
      reqOut += p.reqOut || 0;
      pieceIn += p.pieceIn || 0;
      rejected += p.rejected || 0;
    }
    return {
      peers: this.peers.size, unchoked, interested, withBitfield, reqOut, pieceIn, rejected,
      candidates: this.candidates.length, badAddresses: this.badAddr.size, handshakeSilences: this.badStrikes.size,
      seedersConnected: this.seedersConnected(),
      partialPieces: this.partials.size,
      rateBps: Math.round(this.rate), downloaded: this.downloaded, uploaded: this.uploaded,
      ...this.stats,
    };
  }
}

/** Bit test against a peer's have-set; kept local so the hot loop does not pay a module hop. */
function peerwireHas(p, i) {
  if (!p.bitfield || i < 0) return false;
  const b = i >> 3;
  return b < p.bitfield.length && (p.bitfield[b] & (0x80 >> (i & 7))) !== 0;
}

module.exports = { Swarm, PartialPiece, MAX_CONNECTIONS, MIN_CONNECTIONS, SOFT_CAP_BPS, HARD_CAP_BPS, ENDGAME_PIECES };
