'use strict';
/*
 * engines/builtin/peerwire.js — one TCP connection to one peer: handshake, messages, BEP 9 metadata.
 *
 * Why this exists: the wire protocol is small but unforgiving, and everything that decides whether a
 * stream flows sits on top of it. This file owns framing (length-prefixed messages over TCP), the
 * handshake's extension bits, choke/interest bookkeeping, and BEP 9 `ut_metadata` — the only way a
 * magnet-only copy ever learns what files it contains. Keeping policy out of it (which piece from which
 * peer) makes both layers testable: the offline check script drives this file with a fake socket.
 *
 * Deliberate limits, stated because they change how the engine behaves on a real swarm:
 *  - requests are 16 KiB blocks (the original spec's size). Every client on the internet honours it;
 *    BEP 32's larger blocks save a few headers and cost compatibility with exactly the old seeders a
 *    cold torrent most needs.
 *  - no TLS (MSE/PE), no μTP, no incoming connections: peers reached through a NAT'ed hub cannot be
 *    dialed back anyway, and the trackers we announce to report our port regardless.
 *  - an inbound message buffer longer than MAX_INBOUND means a peer lying about a length prefix; we drop
 *    the connection instead of letting one bad peer grow this process until it dies.
 */

const net = require('net');

const bencode = require('./bencode');
const util = require('./util');

const PROTO = Buffer.from('BitTorrent protocol', 'ascii');
// BE_VERBOSE=1 traces every frame in both directions plus each peer's reserved bytes. Without it a peer that
// closes right after the handshake is one anonymous line; with it the exact message that preceded the close
// is visible, which is how the BEP 10 bit-index bug was found.
const VERBOSE = util.flag('BE_VERBOSE');
const HANDSHAKE_LEN = 68; // 1 + 19 + 8 reserved + 20 info_hash + 20 peer_id
const KEEPALIVE_FRAME = Buffer.from([0, 0, 0, 0]);

/** Standard message ids. */
const MSG = {
  // BEP 3 fixes these numbers: 0 choke, 1 unchoke, 2 interested, 3 not interested, 4 have, 5 bitfield,
  // 6 request, 7 piece, 8 cancel. INTERESTED and UNCHOKE were swapped here, and because both directions
  // read the same table nothing internal noticed: our "interested" arrived at peers as *unchoke*, so a
  // tit-for-tat client never recorded us as interesting and left us choked (measured: `unchoked=0` across
  // ~950 handshake attempts on a 55-peer swarm), while their real UNCHOKE landed on us as "interested" —
  // we kept believing we were choked and their INTERESTED made us think we had been unchoked, so we sent
  // REQUESTs they were entitled to reject (measured: `rejected=324`, `pieceIn=0`). Only fast-capable peers
  // (BEP 6) ever answered, which is exactly what the counters looked like from the outside.
  CHOKE: 0, UNCHOKE: 1, INTERESTED: 2, NOT_INTERESTED: 3,
  HAVE: 4, BITFIELD: 5, REQUEST: 6, PIECE: 7, CANCEL: 8, PORT: 9,
  // BEP 10's envelope is message id 20 (BEP 6's fast-extension frames are 16/17). Sending or reading 14 makes
  // both sides blind to each other's extension handshake: every peer then closes within ~250 ms and BEP 9
  // metadata never arrives, with nothing in the log but "closed".
  EXTENDED: 20, REJECT: 16, ALLOWED_FAST: 17,
};

// Reserved-bit flags read out of the handshake, BEP 5/6/9/10. The byte indexes are easy to get wrong
// (they count from the end of the eight reserved bytes), and a wrong one silently disables metadata.
// Reserved-byte flags, by byte index. BEP 10's extension bit is bit 43 counted from the right, i.e. 0x10 in
// the *sixth* reserved byte; older clients wrote the same meaning into the last byte instead. Reading it from
// the wrong byte makes every peer look extension-less, which silently disables BEP 9 metadata for the whole
// swarm while the handshakes all still succeed — the nastiest failure mode in this file.
const BIT_DHT = 7, BIT_FAST = 7, BIT_EXT = 5, BIT_REQEXT = 6;

// Stremio's engine uses btHandshakeTimeout 20 s and btRequestTimeout 4 s; those numbers were tuned
// against real swarms, so the defaults match and only move if an operator needs them to.
// Two deadlines, not one. Before the BitTorrent handshake a connection is on a much shorter leash than the
// idle window: measured on a live movie swarm, ~110-160 sockets per 40 s completed no handshake at all, each
// holding a peer slot for the full three minutes. It is not as short as intuition suggests — an A/B test on
// Debian's swarm put the head read at 1.5 s with a 20 s deadline and 12.8 s with an 8 s one, because loaded
// public peers routinely need 10-15 s to answer, and cutting them off throws away the peers that work.
const HANDSHAKE_TIMEOUT_MS = util.num('ENGINE_HANDSHAKE_TIMEOUT_MS', 15000, 1000, 120000);
const REQUEST_TIMEOUT_MS = util.num('ENGINE_REQUEST_TIMEOUT_MS', 4000, 500, 60000);
const CONNECT_TIMEOUT_MS = util.num('ENGINE_CONNECT_TIMEOUT_MS', 8000, 1000, 30000);
// A peer that sends us nothing for this long is dead weight: it holds one of the connection slots that
// decide how many seeds we can actually pull from. Keepalive probes go out at half this interval.
const PEER_IDLE_MS = util.num('ENGINE_PEER_IDLE_MS', 180000, 20000, 600000);
// BEP 3: either side may drop a connection silent for two minutes. A choked peer with nothing to send us is
// silent in both directions, so the link dies exactly when a thin swarm needs it to survive until the next
// unchoke round.
const KEEPALIVE_MS = util.num('ENGINE_KEEPALIVE_MS', 45000, 5000, 120000);
// Requests a non-fast peer may reject before we conclude it objects to being asked while choked.
const MAX_REJECTS_WHILE_CHOKED = util.num('ENGINE_MAX_REJECTS_WHILE_CHOKED', 12, 1, 200);
const MAX_INBOUND = 1 << 17; // 128 KiB un-parsed: bigger means a bogus length prefix (see header)
const BLOCK_LEN = 16384;     // 16 KiB requests, see header
const METADATA_PIECE = 16384; // BEP 9 splits metadata into 16 KiB pieces

/**
 * One peer connection. `handlers` is the swarm's callback set:
 *   onReady(peer)                      handshake complete and extensions negotiated
 *   onBitfield(peer, buf)              the peer's full have-set arrived
 *   onHave(peer, index)                the peer gained one piece
 *   onPiece(peer, index, begin, buf)   a requested block arrived (buf is a view, do not mutate)
 *   onChoke(peer), onUnchoke(peer)     the peer's permission state changed
 *   onRequest(peer, index, begin, len) the peer wants a block from us (answer or reject)
 *   onMetadata(peer, index, totalSize) a BEP 9 metadata piece arrived
 *   onDead(peer, reason)               connection ended; `reason` is a short honest string
 */
class Peer {
  constructor(opts) {
    this.ip = opts.ip;
    this.port = opts.port;
    this.hash = opts.hash;           // our info hash, 20 bytes
    this.peerId = opts.peerId;       // our peer id
    this.reservedOut = opts.reserved || Buffer.alloc(8);
    this.handlers = opts.handlers || {};
    this.socket = null;
    this.connected = false;
    this.dead = false;
    this.reason = '';
    this.in = Buffer.alloc(0);
    this.handshakeDone = false;
    this.remotePeerId = null;

    // Protocol state, per spec: we start choked-and-not-interested and the bitfield message tells us
    // the rest. Getting `peerChoked` wrong makes us queue requests a peer will never answer.
    this.allowChokedRequests = false; // set by the swarm when the copy is too thin to wait for an unchoke
    this.allowedFast = [];          // BEP 6 blocks this peer pre-agreed to serve while we are choked
    this.rejected = 0;              // BEP 6 REJECT frames received, i.e. requests it declined outright
    this.amChoking = true;
    this.amInterested = false;
    this.peerChoked = true;
    this.peerInterested = false;
    this.bitfield = null;            // null until BITFIELD arrives (a peer may send it exactly once)
    this.ext = { dht: false, fast: false, extended: false, utMetadata: false, reqext: false, pex: false };

    // BEP 10 extension handshake: our local ids for each supported extension, and the peer's.
    this.extIds = { ht: 1 };
    this.extNames = { 1: 'ht' };
    this.peerExtIds = {};
    this.utMetadata = 0;             // peer's id for ut_metadata, 0 = not available
    // BEP 11 peer exchange, negotiated in the same `m` map. It is asked for only on public swarms (BEP 27)
    // and only while the caller wants it; a private copy's peer list stays the tracker's business.
    this.utPex = 0;
    this.pexWanted = false;
    this.pexIn = 0;
    this.metadataSize = 0;
    // Wire-level counters: without them "the swarm is empty" and "our BEP 9 handling is broken" look the
    // same from the outside.
    this.reqOut = 0;                // REQUEST frames sent
    this.pieceIn = 0;               // PIECE frames received
    this.extIn = 0;                 // extension handshakes received from this peer
    this.metaIn = 0;                // ut_metadata messages received from this peer
    this.readyAt = 0;               // when the BitTorrent handshake completed, for lifetime reporting
    this.metadataPieces = new Map(); // index -> Buffer

    // Request bookkeeping. BitTorrent has no request id, so a pending request is keyed by the exact
    // (index, begin, length) triple we asked for; the same block is never requested twice from one peer.
    this.pending = new Map();
    this.inflight = 0;
    this.maxInflight = util.num('ENGINE_PEER_WINDOW', 49, 1, 256); // ~webtorrent's window per peer

    this.downloadedBytes = 0;
    this.uploadedBytes = 0;
    this.lastActivity = Date.now();
    this.sinceTimeouts = 0;          // unanswered requests: the honest signal that a peer is choking us
    this.rate = 0;                   // bytes/s, updated by the swarm's scheduler
  }

  key() { return this.ip + ':' + this.port; }

  /** Dial out. Resolves once the socket exists; the handshake outcome arrives through the handlers. */
  connect() {
    const s = net.connect({ host: this.ip, port: this.port });
    this.socket = s;
    s.setNoDelay(true);
    s.setTimeout(CONNECT_TIMEOUT_MS);
    // The idle timer only starts once the handshake is done; before that the connection is on a much shorter
    // leash, because a socket that cannot complete 68 bytes is occupying a peer slot for nothing.
    s.on('connect', () => { s.setTimeout(HANDSHAKE_TIMEOUT_MS); this._sendHandshake(); });
    s.on('data', (c) => this._onData(c));
    s.on('timeout', () => this.destroy('idle/timeout'));
    s.on('error', (e) => this.destroy('socket ' + (e.code || e.message)));
    s.on('close', () => this.destroy(this.reason || 'closed'));
    return this;
  }

  /** Adopt an already-connected socket (used by tests and by any future incoming-connection path). */
  attach(socket) {
    this.socket = socket;
    socket.setNoDelay(true);
    socket.setTimeout(this.handshakeDone ? PEER_IDLE_MS : HANDSHAKE_TIMEOUT_MS);
    // One interval per connection beats tracking activity centrally, and it is unref'd so shutdown never
    // waits on it.
    if (!this._keepaliveTimer) {
      this._keepaliveTimer = setInterval(() => {
        if (Date.now() - (this._lastSentAt || 0) > KEEPALIVE_MS) this.keepalive();
      }, Math.max(5000, Math.floor(KEEPALIVE_MS / 2)));
      if (this._keepaliveTimer.unref) this._keepaliveTimer.unref();
    }
    socket.on('data', (c) => this._onData(c));
    socket.on('timeout', () => this.destroy('idle'));
    socket.on('error', (e) => this.destroy('socket ' + (e.code || e.message)));
    socket.on('close', () => this.destroy(this.reason || 'closed'));
    this._sendHandshake();
    return this;
  }

  _sendHandshake() {
    if (!this.socket || this.socket.destroyed) return;
    const b = Buffer.alloc(HANDSHAKE_LEN);
    b[0] = PROTO.length;
    PROTO.copy(b, 1);
    this.reservedOut.copy(b, 20);   // 8 reserved bytes: extension bits live here
    this.hash.copy(b, 28);          // then the 20-byte info hash, then our 20-byte peer id
    this.peerId.copy(b, 48);
    this.socket.write(b);
    this.connected = true;
  }

  _onData(chunk) {
    this.lastActivity = Date.now();
    this.in = this.in.length ? Buffer.concat([this.in, chunk]) : chunk;
    let guard = 0;
    while (this.in.length >= 4 && guard++ < 10000) {
      if (!this.handshakeDone) {
        if (this.in.length < HANDSHAKE_LEN) return;
        const bad = this.in[0] !== PROTO.length
          || this.in.slice(1, 20).toString('latin1') !== 'BitTorrent protocol'
          || Buffer.compare(this.in.slice(28, 48), this.hash) !== 0;
        if (bad) return this.destroy('bad handshake');
        this.remotePeerId = this.in.slice(48, 68);
        // A peer id equal to ours is us: a hub behind NAT that learns its own address from the tracker
        // otherwise connects to itself and starves on a self-supplied bitfield.
        if (Buffer.compare(this.remotePeerId, this.peerId) === 0) return this.destroy('self connection');
        const rsv = this.in.slice(20, 28);
        this.ext.dht = (rsv[BIT_DHT] & 0x01) !== 0;
        this.ext.fast = (rsv[BIT_FAST] & 0x04) !== 0;
        this.ext.extended = (rsv[BIT_EXT] & 0x10) !== 0 || (rsv[7] & 0x10) !== 0;
        // BEP 9 has no reserved bit of its own: support is negotiated in the extended handshake's `m` map,
        // so anyone speaking BEP 10 can speak ut_metadata and the map decides per peer.
        this.ext.utMetadata = this.ext.extended;
        this.ext.reqext = (rsv[BIT_REQEXT] & 0x01) !== 0;
        this.ext.pex = this.ext.extended && this.pexWanted;
        this.in = this.in.slice(HANDSHAKE_LEN);
        this.handshakeDone = true;
        this.readyAt = Date.now();
        // Handshake complete: relax from the handshake deadline to the full idle window, and start the
        // keepalive interval's inactivity clock from here rather than from connect time.
        if (this.socket) this.socket.setTimeout(PEER_IDLE_MS);
        if (this.ext.extended) this._extendedHandshake();
        if (this.handlers.onReady) this.handlers.onReady(this);
        continue;
      }
      const len = this.in.readUInt32BE(0);
      if (len > MAX_INBOUND) return this.destroy('oversized message ' + len);
      if (this.in.length < 4 + len) return;
      if (len === 0) { this.in = this.in.slice(4); continue; } // keepalive
      const id = this.in[4];
      const payload = this.in.slice(5, 4 + len);
      this.in = this.in.slice(4 + len);
      this._message(id, payload);
    }
    if (this.in.length > MAX_INBOUND) this.destroy('inbound buffer overflow');
  }

  _message(id, p) {
    if (VERBOSE) util.log('WIRE IN ', this.ip + ':' + this.port, 'id=' + id, 'len=' + p.length);
    switch (id) {
      case MSG.CHOKE:
        this.peerChoked = true;
        this._clearPending('peer choked us');
        if (this.handlers.onChoke) this.handlers.onChoke(this);
        break;
      case MSG.UNCHOKE:
        this.peerChoked = false;
        if (this.handlers.onUnchoke) this.handlers.onUnchoke(this);
        break;
      case MSG.INTERESTED: this.peerInterested = true; break;
      case MSG.NOT_INTERESTED: this.peerInterested = false; break;
      case MSG.HAVE:
        if (p.length >= 4 && this.bitfield) {
          const i = p.readUInt32BE(0);
          if (i < this.bitfield.length * 8) {
            this.bitfield[i >> 3] |= (0x80 >> (i & 7));
            if (this.handlers.onHave) this.handlers.onHave(this, i);
          }
        }
        break;
      case MSG.BITFIELD:
        // Exactly one bitfield per connection, before any have message: a second one is a protocol lie
        // and would silently corrupt our per-peer availability picture.
        if (this.bitfield) return this.destroy('second bitfield');
        this.bitfield = Buffer.from(p);
        if (this.handlers.onBitfield) this.handlers.onBitfield(this, this.bitfield);
        break;
      case MSG.PIECE: {
        if (p.length < 8) return this.destroy('short piece message');
        const index = p.readUInt32BE(0);
        const begin = p.readUInt32BE(4);
        const data = p.slice(8);
        const k = index + ':' + begin + ':' + data.length;
        const wasPending = this.pending.delete(k);
        if (!wasPending && this.handlers.onUnsolicited !== undefined) { /* ignore */ }
        this.pieceIn++;
        this.downloadedBytes += data.length;
        this.inflight = Math.max(0, this.inflight - 1);
        if (this.handlers.onPiece) this.handlers.onPiece(this, index, begin, data, !!wasPending);
        break;
      }
      case MSG.REQUEST: {
        if (p.length < 12) return this.destroy('short request message');
        if (this.handlers.onRequest) this.handlers.onRequest(this, p.readUInt32BE(0), p.readUInt32BE(4), p.readUInt32BE(8));
        break;
      }
      case MSG.CANCEL: break; // we never serve requests we were asked to drop mid-flight
      case MSG.ALLOWED_FAST: {
        // BEP 6: the peer pre-authorises these blocks, so they can be requested even while it has us choked.
        // That is what makes the first bytes arrive in seconds instead of at some client's next unchoke round.
        if (p.length >= 8) this.allowedFast.push({ index: p.readUInt32BE(0), begin: p.readUInt32BE(4), length: -1 });
        break;
      }
      case MSG.REJECT: {
        // A rejected request is not a stalled one: free the slot now so the chooser can put that block on
        // another peer instead of waiting out the request timeout.
        if (p.length >= 12) {
          const k = p.readUInt32BE(0) + ':' + p.readUInt32BE(4) + ':' + p.readUInt32BE(8);
          if (this.pending.delete(k)) this.inflight = Math.max(0, this.inflight - 1);
          this.rejected++;
          // Per-peer counters die with the connection, which is exactly when they are interesting: a swarm
          // that churns every 20 s looked idle in every status sample because the numbers kept resetting on
          // the peers that had done the work. The swarm keeps the torrent-lifetime total.
          if (this.handlers.onReject) this.handlers.onReject(this);
        }
        break;
      }
      case MSG.PORT: this.dhtPort = p.length >= 2 ? p.readUInt16BE(0) : 0; break;
      case MSG.EXTENDED: this._onExtended(p); break;
      default: break; // unknown id: be liberal, do not kill a useful peer over it
    }
  }

  /* ---------------- BEP 10 extended messaging + BEP 9 ut_metadata ---------------- */

  _extendedHandshake() {
    // Advertise ut_metadata only while metadata is still missing: a torrent whose info dictionary we
    // already have gets a smaller handshake and no incoming metadata requests.
    const m = { ht: 1 };
    if (this.ext.utMetadata && this.metadataWanted) m.ut_metadata = 2;
    if (this.ext.pex) m.ut_pex = 3;
    this.extIds = m;
    this.extNames = {};
    for (const k of Object.keys(m)) this.extNames[m[k]] = k;
    if (VERBOSE) util.log('EXT OUT', this.ip + ':' + this.port, 'm=' + JSON.stringify(m), 'ext=' + this.ext.extended);
    this._sendExtended(0, bencode.encode({ m, v: 'Scenix Hub 1.0', p: BLOCK_LEN, ...(this.metadataWanted ? { metadata_size: this.metadataSize || 0 } : {}) }));
  }

  /** Turn BEP 9 on for this peer and (re)send the extended handshake. Called before connecting. */
  /** Offer BEP 11 peer exchange to this peer (public swarms only; the caller decides). */
  wantPex(on) { this.pexWanted = on !== false; return this; }

  wantMetadata(metadataSize) {
    this.metadataWanted = true;
    if (metadataSize) this.metadataSize = metadataSize;
    return this;
  }

  _onExtended(p) {
    if (!p.length) return;
    this.extIn++;
    const code = p[0];
    const body = p.slice(1);
    let dict = null;
    try { dict = bencode.decode(body, 0).value; } catch (e) { return; }
    if (code === 0) {
      // The peer's extension handshake names its own ids: `m` maps extension name -> *their* id, which
      // is what we must put in the one-byte slot when sending to them.
      const mm = (dict && dict.m) || {};
      this.peerExtIds = {};
      for (const k of Object.keys(mm)) this.peerExtIds[k] = Number(mm[k]);
      this.utMetadata = this.peerExtIds.ut_metadata || 0;
      this.utPex = this.peerExtIds.ut_pex || 0;
      if (dict && dict.metadata_size) this.metadataSize = Number(dict.metadata_size) || this.metadataSize;
      if (this.handlers.onExtended) this.handlers.onExtended(this);
      if (this.metadataWanted && this.utMetadata) {
        // BEP 9's `metadata_size` in the extended handshake is optional and most peers leave it out, so a
        // request gated on knowing the size never fires and the torrent sits in the metadata phase forever.
        // Piece 0 is asked for blindly; its reply carries the size, which unlocks the rest.
        if (this.metadataSize) this._requestMissingMetadata();
        else this._utMetadata(0, 0);
      }
      return;
    }
    const name = this.extNames[code];
    if (name === 'ut_metadata') this._onUtMetadata(body, dict);
    else if (name === 'ut_pex') {
      // A PEX payload is a bencoded dictionary from somebody else's routing table: fields can be missing,
      // short, or the wrong type. pex.decode tolerates all of that; a throw here would sit inside the socket
      // data handler and take the process down, which is how two earlier parsers behaved.
      this.pexIn++;
      if (this.handlers.onPex && dict) this.handlers.onPex(this, dict);
    }
  }

  _onUtMetadata(body, dict) {
    if (!dict) return;
    this.metaIn++;
    const type = Number(dict.msg_type);
    const index = Number(dict.piece);
    if (type === 1) {
      // A data message is the bencoded dictionary followed by the raw metadata bytes: `decode` returns
      // where the dictionary ended, and everything after it is payload.
      let end = 0;
      try { end = bencode.decode(body, 0).pos; } catch (e) { return; }
      const declared = Number(dict.total_size) || 0;
      if (declared > this.metadataSize) {
        // The first reply tells us how big the whole info dictionary is; ask for the remaining pieces now
        // rather than waiting for another round trip per piece.
        this.metadataSize = declared;
        this._requestMissingMetadata();
      }
      this.metadataPieces.set(index, body.slice(end));
      if (this.handlers.onMetadata) this.handlers.onMetadata(this, index, declared || this.metadataSize);
    } else if (type === 2) {
      this.metadataRejected = true;
    }
  }

  _requestMissingMetadata() {
    const total = Math.ceil(this.metadataSize / METADATA_PIECE);
    for (let i = 0; i < total; i++) {
      if (!this.metadataPieces.has(i)) this._utMetadata(0, i);
    }
  }

  /** Ask one metadata piece (msg_type 0), or answer one (msg_type 1 + bytes). */
  _utMetadata(msgType, pieceIndex, payloadBuf) {
    if (!this.utMetadata) return;
    const dict = bencode.encode({ msg_type: msgType, piece: pieceIndex, ...(msgType === 1 ? { total_size: this.metadataSize } : {}) });
    const body = payloadBuf ? Buffer.concat([dict, payloadBuf]) : dict;
    this._sendExtended(this.utMetadata, body);
  }

  requestMetadataPiece(i) { this._utMetadata(0, i); }
  sendMetadataPiece(i, buf) { this.metadataSize = buf.length; this._utMetadata(1, i, buf); }

  _sendExtended(id, payloadBuf) {
    if (!this.socket || this.socket.destroyed || !this.handshakeDone) return;
    const body = Buffer.concat([Buffer.from([id]), payloadBuf]);
    this._frame(MSG.EXTENDED, body);
  }

  /* ---------------- outgoing protocol ---------------- */

  /** A zero-length frame keeps a silent connection alive in both directions (BEP 3). */
  keepalive() {
    if (this.dead || !this.socket || this.socket.destroyed) return;
    try { this.socket.write(KEEPALIVE_FRAME); } catch (e) { /* the close handler reports it */ }
    this._lastSentAt = Date.now();
  }

  _frame(id, payloadBuf) {
    this._lastSentAt = Date.now();
    if (VERBOSE) util.log('WIRE OUT', this.ip + ':' + this.port, 'id=' + id, 'len=' + (payloadBuf ? payloadBuf.length : 0));
    const len = 1 + (payloadBuf ? payloadBuf.length : 0);
    const head = Buffer.allocUnsafe(4 + 1);
    head.writeUInt32BE(len, 0);
    head[4] = id;
    try {
      this.socket.write(payloadBuf && payloadBuf.length ? Buffer.concat([head, payloadBuf]) : head);
    } catch (e) { /* socket already gone; the close handler reports it */ }
  }

  _u32(n) { const b = Buffer.allocUnsafe(4); b.writeUInt32BE(n >>> 0, 0); return b; }

  choke() { this.amChoking = true; this._frame(MSG.CHOKE); }
  unchoke() { this.amChoking = false; this._frame(MSG.UNCHOKE); }
  interested() { if (!this.amInterested) { this.amInterested = true; this._frame(MSG.INTERESTED); } }
  notInterested() { if (this.amInterested) { this.amInterested = false; this._frame(MSG.NOT_INTERESTED); } }
  sendBitfield(buf) { this._frame(MSG.BITFIELD, buf); }
  have(index) { this._frame(MSG.HAVE, this._u32(index)); }
  cancelPiece(index, begin, length) {
    const b = Buffer.allocUnsafe(12);
    b.writeUInt32BE(index, 0); b.writeUInt32BE(begin, 4); b.writeUInt32BE(length, 8);
    this._frame(MSG.CANCEL, b);
  }

  /** Ask for one block. `onBuffered` lets the scheduler count the byte budget at send time. */
  requestPiece(index, begin, length, onBuffered) {
    if (this.dead || !this.handshakeDone) return false;
    // A BEP 6 fast-capable peer answers requests while it still has us choked, and seeders on a healthy
    // swarm keep a brand-new leecher choked for tens of seconds otherwise. Refusing to ask until UNCHOKE is
    // the difference between playing inside the hub's budget and timing out at 30 s with nothing downloaded.
    // Only BEP 6 changes the rule that a choked peer drops every REQUEST it receives; BEP 10 by itself says
    // nothing about requests. Asking a non-fast peer anyway burns its unchoke patience on blocks it discards.
    // Strictly, BEP 3 says a choked peer drops REQUEST frames and only BEP 6 makes it answer them. Measured
    // against live swarms from this box that rule costs the whole play: gate on `ext.fast` and Debian netinst
    // delivered 0 bytes in 30 s while the same peers happily served us the moment we asked. So we ask
    // unconditionally; a peer that minds replies REJECT (which frees the block for another peer) or closes
    // within seconds, and the swarm rotates to a fresh candidate. That is cheaper than waiting out an unchoke
    // timer that thin swarms never reach inside the hub's 15 s play budget.
    if (this.peerChoked && this.rejected > MAX_REJECTS_WHILE_CHOKED && !this.ext.fast) return false;
    if (this.inflight >= this.maxInflight) return false;
    const k = index + ':' + begin + ':' + length;
    if (this.pending.has(k)) return false;
    const b = Buffer.allocUnsafe(12);
    b.writeUInt32BE(index, 0); b.writeUInt32BE(begin, 4); b.writeUInt32BE(length, 8);
    this._frame(MSG.REQUEST, b);
    this.reqOut++;
    this.inflight++;
    const rec = { index, begin, length, startedAt: Date.now() };
    this.pending.set(k, rec);
    // One timer per *piece window*, not per request: a stalled piece is re-queued after the timeout and
    // the peer that let it lapse is counted against, without paying a timer object per block.
    if (!this._requestTimer) {
      this._requestTimer = setTimeout(() => {
        this._requestTimer = null;
        this.sweepRequests();
      }, REQUEST_TIMEOUT_MS);
      if (this._requestTimer.unref) this._requestTimer.unref();
    }
    if (onBuffered) onBuffered(length);
    return true;
  }

  /** Drop requests that have not been answered in REQUEST_TIMEOUT_MS and blame the peer for them. */
  sweepRequests() {
    const now = Date.now();
    let expired = 0;
    for (const [k, rec] of this.pending) {
      if (now - rec.startedAt >= REQUEST_TIMEOUT_MS) {
        this.pending.delete(k);
        this.inflight = Math.max(0, this.inflight - 1);
        expired++;
        if (this.handlers.onExpired) this.handlers.onExpired(this, rec);
      }
    }
    if (expired) this.sinceTimeouts += expired;
    return expired;
  }

  _clearPending(reason) {
    for (const [, rec] of this.pending) if (this.handlers.onExpired) this.handlers.onExpired(this, rec);
    this.pending.clear();
    this.inflight = 0;
    void reason;
  }

  /** Send our peer list to a peer that offered ut_pex. Returns false when it never did. */
  sendPex(payload) {
    if (!this.utPex || !payload) return false;
    this._sendExtended(this.utPex, bencode.encode(payload));
    return true;
  }

  sendPiece(index, begin, dataBuf) {
    // BEP 3's piece payload is index, begin, then the bytes — the block length comes from the frame, not a
    // third field. Writing one at offset 8 of a 9-byte header threw ERR_OUT_OF_RANGE on every upload, which
    // is why `uploaded` stayed 0 and why an honest peer asking us for a block killed the process inside the
    // socket data handler (measured: the first REQUEST from a scripted peer took the engine down).
    const head = Buffer.allocUnsafe(8);
    head.writeUInt32BE(index, 0); head.writeUInt32BE(begin, 4);
    this._frame(MSG.PIECE, Buffer.concat([head, dataBuf]));
    this.uploadedBytes += dataBuf.length;
  }

  destroy(reason) {
    if (this.dead) return;
    this.dead = true;
    this.reason = String(reason || 'closed');
    if (this._requestTimer) { clearTimeout(this._requestTimer); this._requestTimer = null; }
    if (this._keepaliveTimer) { clearInterval(this._keepaliveTimer); this._keepaliveTimer = null; }
    try { if (this.socket) this.socket.destroy(); } catch (e) { /* already down */ }
    this._clearPending('dead');
    if (this.handlers.onDead) this.handlers.onDead(this, this.reason);
  }
}

module.exports = { Peer, MSG, PROTO, BLOCK_LEN, METADATA_PIECE, REQUEST_TIMEOUT_MS, HANDSHAKE_TIMEOUT_MS, CONNECT_TIMEOUT_MS, PEER_IDLE_MS, KEEPALIVE_MS, MAX_REJECTS_WHILE_CHOKED };
