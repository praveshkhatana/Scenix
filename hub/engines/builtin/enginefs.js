'use strict';
/*
 * engines/builtin/enginefs.js — one torrent's whole life, and the choice of which piece to fetch next.
 *
 * Why this exists: everything the hub asks about a copy is answered here. A magnet comes in, metadata
 * lands over BEP 9, the file list is named in exactly the shape core/gateway.js parses, viewers attach to
 * one file inside it, and bytes are served from a cache that either already holds them or must go and get
 * them. The scheduler below is the difference between "starts immediately" and "buffers twice a minute",
 * so it is written as policy with numbers attached rather than folklore.
 *
 * THE SELECTION RULE, stated plainly: a viewer at byte N of file F gets the pieces covering N and upward,
 * in file order, from every peer that has them — not rarest-first, not from byte 0. Sequential order is
 * what makes playback start and keeps a seek cheap; rarest-first only earns its keep when nobody is
 * watching and the torrent is being completed in the background. Two priorities around the play head
 * (critical / play-ahead) mirror the critical-piece set stremio-server's engine keeps around its own
 * stream, because one slow peer must never be able to hold up the four megabytes the player needs now.
 *
 * Idle teardown is the other half of this file. core/gateway.js spends real complexity fighting
 * TorrServer's habit of closing a torrent 600 s after its last reader — a re-open measured there at
 * 19-108 s, which the household experiences as "the picture stopped mid-scene". This engine closes the
 * *swarm* and keeps the metadata plus the cache: a re-add answers with the file list already known, in
 * milliseconds, and rejoining peers costs seconds rather than a metadata round trip through a cold swarm.
 */

const crypto = require('crypto');

const bencode = require('./bencode');
const cachedir = require('./cachedir');
const diskcache = require('./diskcache');
const dhtMod = require('./dht');
const magnet = require('./magnet');
const metainfo = require('./metainfo');
const peerwire = require('./peerwire');
const piecemap = require('./piecemap');
const resumeMod = require('./resume');
const swarmMod = require('./swarm');
const trackersMod = require('./trackers');
const util = require('./util');

// A viewer needs the pieces around where they are, not the whole torrent: 32 MB ahead is ~25 s of a
// 10 Mbps copy — more buffer than any player here asks for, far less memory than a season pack needs.
const PLAYAHEAD_BYTES = Math.max(4e6, util.num('ENGINE_PLAYAHEAD_MB', 32) * 1048576);
// Asked for first, from every peer at once, so one stalled connection cannot gate playback.
const CRITICAL_BYTES = Math.max(1e6, util.num('ENGINE_CRITICAL_MB', 4) * 1048576);
// How long one HTTP read window waits for pieces before giving the player an incomplete answer; the
// player retries on its own and the fetch keeps going either way.
// How long one /play read may wait for pieces before answering honestly instead of holding the socket.
// Deliberately shorter than the hub's GATEWAY_WARM_MS (15 s): a reader that is still waiting at 15 s has
// already been told nothing by us, and an earlier 502 lets the hub log mbps=0 and re-decide while the copy
// is still warm, rather than sitting on an open connection for another 15 s. Measured cold first bytes on a
// healthy swarm were 6.8-8.0 s, so this never cuts off a copy that was going to answer.
const READ_WAIT_MS = util.num('ENGINE_READ_TIMEOUT_MS', 13000, 2000, 300000);
// Bytes per read window: big enough to amortise the round trip, small enough that the first window of a
// cold seek answers in about a second rather than after the whole play-ahead has landed.
const WINDOW_BYTES = Math.max(64 * 1024, util.num('ENGINE_WINDOW_KB', 512) * 1024);
// Stream and torrent teardown — stremio-server ships idle stream 20 s / engine 120 s, and those two
// numbers are why a paused film does not pin a swarm open for hours.
const STREAM_IDLE_MS = util.num('ENGINE_STREAM_IDLE_MS', 20000, 1000, 600e3);
const TORRENT_IDLE_MS = util.num('ENGINE_TORRENT_IDLE_MS', 120000, 5000, 3600e3);
// How many torrents may hold a live peer swarm at once; beyond it the coldest unwatched one goes quiet
// but keeps its metadata and cache, so switching back to it is instant.
const MAX_LIVE = util.num('ENGINE_MAX_LIVE_TORRENTS', 3, 1, 32);
// One magnet plus our injected list is plenty; beyond this an announce round costs more sockets than peers.
const MAX_TRACKERS = util.num('ENGINE_MAX_TRACKERS', 8, 1, 32);
// A failed torrent is forgotten outright after this, so the next Play press starts a clean attempt;
// core/gateway.js keeps its own per-kind blacklist on top of that.
const ERROR_TTL_MS = util.num('ENGINE_ERROR_TTL_MS', 15 * 60e3, 30e3, 3600e3);
// Metadata budget for the copy itself: past it the torrent is reported as still resolving ("waiting"),
// which is the state gateway.js deliberately does not blacklist.
const METADATA_BUDGET_MS = util.num('ENGINE_METADATA_TIMEOUT_MS', 45000, 5000, 300000);
// Below this peer count a public torrent rarely sustains an HD copy, so ask the trackers and DHT for
// more (stremio's btMinPeersForStable is the same threshold, for the same reason).
// Blocks fetched per mirror per step (a 2 s loop). A web seed is a plain HTTP server: generous enough that
// eight pieces a step is ~260 KB/s per mirror measured on the public Debian seeds, and bounded so one slow
// mirror cannot hold the loop while peers are idle.
const WEBSEED_PIECES_PER_STEP = util.num('ENGINE_WEBSEED_PIECES', 8, 1, 64);

const MIN_PEERS_FOR_STABLE = util.num('ENGINE_MIN_PEERS_STABLE', 5, 1, 64);
// Port announced to trackers and used for inbound peers + DHT. One port for both is what makes a single
// NAT mapping enough; if it is taken we run outbound-only rather than refusing to start.
const LISTEN_PORT = util.num('ENGINE_LISTEN_PORT', 6881, 1, 65535);

/** Piece priorities. Higher is fetched first; ties break by position, which keeps playback sequential. */
const PRI_CRITICAL = 100, PRI_PLAY = 50, PRI_BG = 10;
// A file being watched at two places at once (a viewer mid-film plus the hub's keep-warm read at offset
// zero) must not drag one window onto the other: gateway.js documents that an engine whose single cache
// jumps backwards starves the player at a point it had already passed. Windows per file are capped so a
// pathological number of seeks cannot ask for the whole torrent at once.
const MAX_WINDOWS_PER_FILE = util.num('ENGINE_MAX_WINDOWS_PER_FILE', 4, 1, 16);

const BUILTIN_VERSION = '1.0.0';

let streamSeq = 0;

class Stream {
  /** One viewer's worth of demand: where in the torrent they are, and how far ahead to keep filling. */
  constructor(fileId, torrentPos, windowEnd, prio) {
    this.id = ++streamSeq;
    this.fileId = fileId;
    this.pos = torrentPos;
    this.windowEnd = windowEnd;   // exclusive torrent offset
    this.prio = prio;             // 0..100, from the `enginefs-prio` header
    this.readers = 0;             // open HTTP reads on this file right now
    this.lastUse = Date.now();
    this.createdAt = Date.now();
    this.bytesServed = 0;
    this.firstByteMs = null;
  }
}

class Torrent {
  constructor(engine, link, parsed) {
    this.engine = engine;
    this.link = String(link || '').trim();
    this.magnetInfo = parsed || magnet.parseMagnet(this.link);
    this.hash = this.magnetInfo.hash || '';
    this.hashBuf = util.unhex(this.hash);
    this.peerId = util.PEER_ID;
    this.state = this.magnetInfo.error ? 'error' : 'metadata'; // metadata | ready | error
    this.error = this.magnetInfo.error || null;
    this.name = this.magnetInfo.dn || '';
    this.trackers = this.magnetInfo.trackers.slice();
    // Tracker injection: a magnet carries only the endpoints whoever published it chose to list, and those
    // are routinely two dead UDP hosts. A streaming engine that cannot find peers looks broken, so our own
    // short list of large public trackers covers that — and it is remembered per torrent, because BEP 27 says a
    // private swarm's list is authoritative and must not be announced to strangers.
    // Injected unless the swarm is private (BEP 27: a private torrent's announce list is authoritative, and
    // announcing it to strangers leaks who else is downloading it). Otherwise the extras are added even when the
    // torrent names its own tracker, because measured on Debian's netinst copy the tracker it names answered in
    // the evening with addresses we could not dial at all — peers decayed to zero and no byte arrived — while
    // with the shared list present the same copy served 0.7-15 Mbps depending on the hour. A wider candidate pool
    // beats pool saturation as long as silent sockets stop occupying slots, which is what the handshake deadline
    // and the strike model in swarm.js are for.
    this.injectedTrackers = [];
    this.privateSwarm = !!this.magnetInfo.private;    // BEP 27 scope: also decides whether BEP 11 PEX applies
    this.extrasPending = !!this.magnetInfo.private;   // a private swarm is never rescued with strangers
    if (!this.magnetInfo.private) this._appendExtras();
    this.webseeds = this.magnetInfo.webseeds.slice();
    this.addedAt = Date.now();
    this.lastUse = Date.now();
    this.map = null;
    this.store = null;
    this.swarm = null;
    this.trackersClient = null;
    this.dhtWatch = null;
    this.streams = [];
    this.metadataSize = 0;
    this.metadataPieces = new Map();
    this.wantMetadataOnPeers = true;
    this.badPieces = 0;
    this.badMetadata = 0;
    this.live = false;
    this.stats = { metadataMs: null, firstByteMs: null, resumedPieces: 0, waits: 0, slowWaits: 0, windows: 0 };
    this._wanted = [];
    this._wantedDirty = true;
    this._flags = null;
    this._waiters = [];
    this._resumeAt = 0;
    this._firstRequestAt = 0;
    this._metaDeadline = Date.now() + METADATA_BUDGET_MS;
  }

  /** Handshake reserved bytes: BEP 9 metadata, BEP 10 extensions, BEP 5 DHT (see peerwire.js). */
  reservedIn() {
    const r = Buffer.alloc(8);
    // Bit 43 (sixth byte, 0x10) is BEP 10 extended messaging, which BEP 9 metadata rides on.
    r[5] |= 0x10;
    // Bit 2 of the last byte is BEP 6's fast extension: it lets a seeder hand us ALLOWED_FAST pieces and be
    // asked for them before it bothers to unchoke us. Without it we sit choked until some client's optimistic
    // unchoke timer fires, which on a healthy 700-seed swarm measured longer than the hub's play budget.
    r[7] |= 0x04;
    // Lowest bit of the last byte is BEP 5 DHT, advertised only when the DHT is actually running.
    if (this.dht) r[7] |= 0x01;
    return r;
  }

  /* ---------------- discovery and metadata ---------------- */

  /**
   * Start finding peers. The swarm exists from here on, before any metadata: on a magnet copy the peers
   * are how the file list is obtained at all (BEP 9), so a design that only opened connections after
   * metadata landed could never get metadata.
   */
  begin() {
    if (this.state === 'error' || !this.hashBuf) return;
    this.lastUse = Date.now();
    if (!this.swarm) {
      this.engine.makeRoomFor(this);
      this.swarm = new swarmMod.Swarm(this);
      this.swarm.start();
      this.live = true;
    }
    if (!this.trackersClient && this.trackers.length) {
      this.trackersClient = new trackersMod.Trackers({
        hash: this.hashBuf, peerId: this.peerId, port: this.engine.listenPort, key: this.engine.trackerKey,
        urls: this.trackers,
        counters: () => this.trackerCounters(),
        onPeers: (peers) => this.onDiscoveredPeers(peers, 'tracker'),
      });
      this.trackersClient.start(this.state === 'ready' ? 'started' : undefined);
    } else if (this.trackersClient) this.trackersClient.poke();
    if (this.engine.dht && !this.privateSwarm && !this.dhtWatch) {
      this.dhtWatch = this.engine.dht.watch(this.hashBuf, (peers) => this.onDiscoveredPeers(peers, 'dht'),
        { announcePort: this.engine.listenPort, onOutcome: (o) => util.log('DHT LOOKUP', 'hash=' + this.hash.slice(0, 12),
          'peers=' + ((o.peers || []).length), 'nodes_contacted=' + (o.contacted || 0), 'table=' + (o.nodes || 0), 'why=' + (o.reason || '?')) });
    }
    if (this.magnetInfo.peerHints.length) this.swarm.addPeers(parsePeerHints(this.magnetInfo.peerHints), 'hint');
    if (this.webseeds.length && this.map) this._startWebseeds();
  }

  /** A peer handed us one metadata piece; assemble the info dictionary once every piece is in. */
  onMetadata(peer, index) {
    const src = peer && peer.metadataPieces ? peer.metadataPieces.get(index) : null;
    if (!src) return;
    if (!this.metadataSize && peer.metadataSize) this.metadataSize = peer.metadataSize;
    if (!this.metadataSize) return;
    this.metadataPieces.set(index, Buffer.from(src));
    const need = Math.ceil(this.metadataSize / peerwire.METADATA_PIECE);
    for (let i = 0; i < need; i++) {
      if (!this.metadataPieces.has(i)) return; // still missing pieces; wait for another reply
    }
    const parts = [];
    for (let i = 0; i < need; i++) parts.push(this.metadataPieces.get(i));
    const infoBuf = Buffer.concat(parts).slice(0, this.metadataSize);
    if (crypto.createHash('sha1').update(infoBuf).digest('hex') !== this.hash) {
      // Wrong bytes for that hash: a lying or confused peer. Clear the attempt rather than mixing pieces
      // from two different torrents, and only give up after several peers agree on the same lie.
      this.metadataPieces.clear();
      peer.metadataPieces.clear();
      this.badMetadata++;
      if (this.badMetadata > 4) this.fail('metadata from peers never matched the info hash');
      return;
    }
    this.gotInfo(infoBuf);
  }

  /** Adopt an info dictionary obtained by any route (BEP 9, a .torrent upload, a web seed). */
  gotInfo(infoBuf, cached = false) {
    if (this.map) return true;
    let info;
    try { info = bencode.decodeAll(infoBuf); } catch (e) { this.fail('metadata is not bencoded: ' + e.message); return false; }
    try { this.map = piecemap.build(info); } catch (e) { this.fail('unusable torrent contents: ' + e.message); return false; }
    this.enforcePrivateScope(info);
    this.name = this.name || (Buffer.isBuffer(info.name) ? info.name.toString('utf8') : String(info.name || ''));
    this.state = 'ready';
    this.wantMetadataOnPeers = false;
    this.metadataPieces.clear();
    this.stats.metadataMs = Date.now() - this.addedAt;
    util.log('META OK', 'hash=' + this.hash.slice(0, 12), 'ms=' + this.stats.metadataMs,
      'pieces=' + this.map.pieceCount, 'pieceLen=' + this.map.pieceLen, 'files=' + this.map.files.length,
      'bytes=' + this.map.totalLength, 'trackers=' + this.trackers.length);
    this._openCache();
    if (this.state === 'error') return false;
    if (!cached) cachedir.saveInfo(this.engine.dir, this.hash, infoBuf);
    if (this.webseeds.length) this._startWebseeds();
    // Peers learned before metadata are still connected; point them at pieces now.
    for (const [, p] of this.swarm ? this.swarm.peers : new Map()) this.swarm._fillPeer(p);
    return true;
  }

  /** Take a whole .torrent file (a `GET` of a torrent URL rather than a magnet). */
  adoptTorrentFile(buf) {
    let meta;
    try { meta = metainfo.parseTorrent(buf); } catch (e) { this.fail('bad .torrent: ' + e.message); return false; }
    if (meta.infoHash !== this.hash) { this.fail('the .torrent file is not the hash that was asked for'); return false; }
    for (const t of meta.announces) if (this.trackers.indexOf(t) < 0) this.trackers.push(t);
    return this.gotInfo(bencode.encode(meta.info));
  }

  _openCache() {
    this.store = new diskcache.DiskCache(this.hash, this.map, this.engine.dir);
    const bits = resumeMod.load(this.engine.dir, this.hash, this.map);
    const r = this.store.open(bits);
    if (!r.ok) { this.fail('cannot open the cache: ' + r.error); return; }
    if (bits) {
      this.stats.resumedPieces = this.store.haveCount();
      util.log('RESUME', 'hash=' + this.hash.slice(0, 12), 'have=' + this.stats.resumedPieces + '/' + this.map.pieceCount);
    }
    this._flags = new Uint8Array(this.map.pieceCount);
    this._wantedDirty = true;
  }

  /* ---------------- lifecycle ---------------- */

  fail(reason) {
    if (this.state === 'error') return;
    this.state = 'error';
    this.error = String(reason || 'failed');
    this.errorAt = Date.now();
    util.log('TORRENT FAIL', 'hash=' + this.hash.slice(0, 12), this.error);
    this.goIdle('failed');
  }

  /** Stop talking to the world, keep everything learned: metadata, cache file, resume bits. */
  goIdle(reason) {
    this.live = false;
    this._saveResume();
    // The stopped announce has to be sent while the swarm still exists: the `stopped` event carries our
    // uploaded/downloaded counters, and reading them off a swarm already set to null threw inside a timer and
    // took the whole engine down ~2 min after the last reader closed. Teardown order is the test for that.
    if (this.webseedTimer) { clearInterval(this.webseedTimer); this.webseedTimer = null; }
    if (this.trackersClient) { this.trackersClient.stop(); this.trackersClient = null; }
    if (this.dhtWatch) { this.dhtWatch.stop(); this.dhtWatch = null; }
    if (this.swarm) { this.swarm.stop(reason || 'idle'); this.swarm = null; }
    if (this.store) this.store.close();
  }

  /** What the tracker's announce needs about our transfer totals. Safe with no swarm: an idled torrent still
   *  announces `stopped`, and at that moment there is no swarm to read counters out of. */
  trackerCounters() {
    const sw = this.swarm;
    return {
      uploaded: sw ? sw.uploaded : 0, downloaded: sw ? sw.downloaded : 0,
      // `left` tells the tracker whether we are a leech or a seed; answering it wrong is how a hub
      // that has the whole file still shows up as needing it.
      left: this.map ? Math.max(0, this.map.totalLength - this.haveBytes()) : (this.metadataSize || 1),
    };
  }

  /** Bring an idled torrent back. Metadata is already known, so this costs no swarm round trip. */
  wake() {
    this.lastUse = Date.now();
    if (this.state !== 'ready' || this.live) return;
    if (!this.store) this._openCache();
    else if (this.store.fd < 0) this.store.open(resumeMod.load(this.engine.dir, this.hash, this.map));
    if (this.state === 'error') return;
    this.begin();
    util.log('WAKE', 'hash=' + this.hash.slice(0, 12), 'have=' + this.store.haveCount());
  }

  destroy() {
    this.goIdle('removed');
  }

  /* ---------------- selection ---------------- */

  haveBytes() {
    if (!this.map || !this.store) return 0;
    let b = 0;
    for (let i = 0; i < this.map.pieceCount; i++) if (this.store.has(i)) b += this.map.lenOfPiece(i);
    return b;
  }

  /**
   * Rebuild the wanted list from live demand.
   *
   * Cost is bounded on purpose: a stream contributes only its own window (tens of pieces), so seeking in
   * a 20k-piece season pack never becomes a full-torrent scan. With no streams at all there is nothing a
   * viewer needs, and an open-but-unwatched torrent must not download the rest of a 40 GB pack behind
   * someone's back — it gets a small background window instead, which is what finishes a copy that was
   * started for a reason and lets the hub seed a little while it is open anyway.
   */
  wantedQueue() {
    if (!this._wantedDirty && this._wanted.length >= 0 && this._builtAt === this._seq) return this._wanted;
    if (!this.map) { this._wanted = []; this._wantedDirty = false; this._builtAt = this._seq; return this._wanted; }
    if (!this._flags) this._flags = new Uint8Array(this.map.pieceCount);
    else this._flags.fill(0);
    const best = new Map();
    const add = (index, priority) => {
      if (index < 0 || index >= this.map.pieceCount) return;
      if (this.store.has(index)) return;
      const prev = best.get(index);
      if (!prev || prev.priority < priority) best.set(index, { index, priority });
      this._flags[index] = Math.max(this._flags[index], priority);
    };
    for (const s of this.streams) {
      const from = this.map.firstPieceOf(s.pos);
      const to = this.map.lastPieceOf(Math.min(this.map.totalLength, s.windowEnd));
      const critTo = this.map.lastPieceOf(Math.min(this.map.totalLength, s.pos + CRITICAL_BYTES));
      // The header-raised priority scales both bands, so a client that says "this window matters more"
      // genuinely wins pieces against a background window instead of merely being logged.
      const play = Math.max(PRI_BG, Math.min(PRI_CRITICAL, s.prio || PRI_PLAY));
      const crit = Math.max(play, Math.min(PRI_CRITICAL, (s.prio || PRI_PLAY) * 2));
      for (let i = from; i <= to; i++) add(i, i <= critTo ? crit : play);
    }
    if (!this.streams.length && this.live) {
      let n = 0;
      const limit = this.backgroundPieceLimit();
      for (let i = 0; i < this.map.pieceCount && n < limit; i++) {
        if (!this.store.has(i)) { add(i, PRI_BG); n++; }
      }
    }
    const list = Array.from(best.values());
    list.sort((a, b) => (b.priority - a.priority) || (a.index - b.index));
    this._wanted = list;
    this._wantedDirty = false;
    this._builtAt = this._seq;
    return list;
  }

  get _seq() { return this._seqCounter || 0; }
  markDemand() { this._seqCounter = (this._seqCounter || 0) + 1; this._wantedDirty = true; }

  wantedCount() { return this.wantedQueue().length; }
  isWantedPiece(i) { return !!(this._flags && this._flags[i]); }

  /** Does this peer hold anything we currently want? Drives interested / not-interested. */
  anyWantedIn(bitfield) {
    for (const item of this.wantedQueue()) {
      const b = item.index >> 3;
      if (b < bitfield.length && (bitfield[b] & (0x80 >> (item.index & 7)))) return true;
    }
    return false;
  }

  verify(index, buf) {
    if (!this.map) return false;
    return crypto.createHash('sha1').update(buf).digest().equals(this.map.sha1s[index]);
  }

  /** A verified piece: land it on disk, refresh demand, wake the readers waiting behind it. */
  onPieceVerified(index, buf) {
    try {
      this.store.writePiece(index, buf);
    } catch (e) {
      this.fail('cache write failed: ' + e.message);
      return;
    }
    this.markDemand();
    if (this.stats.firstByteMs === null && this._firstRequestAt) {
      this.stats.firstByteMs = Date.now() - this._firstRequestAt;
      util.log('FIRST PIECE', 'hash=' + this.hash.slice(0, 12), 'ms=' + this.stats.firstByteMs);
    }
    const now = Date.now();
    if (now - this._resumeAt > 5000) { this._resumeAt = now; this._saveResume(); }
    this._notify();
    if (this.swarm && this.swarm.liveCount() < MIN_PEERS_FOR_STABLE && this.wantedCount()) {
      const thin = 'peers=' + this.swarm.liveCount();
      this.injectFallbackTrackers(thin);
      if (this.trackersClient) this.trackersClient.poke();
    }
  }

  /**
   * Peers arriving from an announce or a DHT lookup. Both sources answer asynchronously and can land after the
   * torrent has gone idle and dropped its swarm — dereferencing the null swarm threw a TypeError inside a
   * tracker/DHT callback and killed the whole engine, which the hub saw as its prepared copy being dropped
   * (`GATEWAY SWITCH … dropping prepared=1 warm=1`) and every later press answered 503 warming. Dropping late
   * peers is correct here; the next wake re-announces and gets them again.
   */
  onDiscoveredPeers(list, source) {
    if (!this.swarm) return 0;
    return this.swarm.addPeers(list, source);
  }

  /**
   * BEP 27 decided where the answer is knowable. A magnet carries no privacy flag, so injection happens on the
   * way in and is undone here, once the info dictionary has arrived and proved the swarm private: at that point
   * the injected trackers are dropped from further announces. A torrent loaded from a .torrent file with the
   * flag set never had them added in the first place.
   */
  enforcePrivateScope(info) {
    if (!info || Number(info.private) !== 1) return false;
    // BEP 27: stop announcing a private swarm to the public trackers we injected.
    this.privateSwarm = true;
    if (this.dhtWatch) { this.dhtWatch.stop(); this.dhtWatch = null; }
    if (!this.injectedTrackers.length) return false;
    this.trackers = this.trackers.filter((u) => this.injectedTrackers.indexOf(u) < 0);
    this.injectedTrackers = [];
    if (this.trackersClient) this.trackersClient.setUrls(this.trackers);
    return true;
  }

  /**
   * The unattended head window, in pieces, for this copy's piece length. Zero means "do not pre-roll at all"
   * (ENGINE_BACKGROUND_MB=0), which is a legitimate choice on a box where disk is the constraint and every
   * byte should be one somebody is watching for.
   */
  backgroundPieceLimit() {
    if (!this.map) return 0;
    const mb = this.engine.backgroundMB != null ? this.engine.backgroundMB : 64;
    if (mb <= 0) return 0;
    // The map calls it `pieceLen`. Reading a name that is not there gives NaN, and `n < NaN` is false, so a
    // typo here does not crash — it silently pre-rolls nothing at all, which is exactly what the first A/B run
    // measured (95 MB unattended before this method existed, 0 bytes after, with no error anywhere).
    const len = this.map.pieceLen;
    if (!Number.isFinite(len) || len <= 0) return 0;
    let n = Math.ceil((mb * 1048576) / len);
    if (!Number.isFinite(n)) n = 0;
    const ceiling = this.engine.backgroundPieces != null ? this.engine.backgroundPieces : 4096;
    if (ceiling > 0) n = Math.min(n, ceiling);
    return Math.min(n, this.map.pieceCount);
  }

  /** Appends the shared public-tracker list up to the per-torrent cap. */
  _appendExtras() {
    for (const u of trackersMod.defaultExtras()) {
      if (this.trackers.length >= MAX_TRACKERS) break;
      if (this.trackers.indexOf(u) < 0) { this.trackers.push(u); this.injectedTrackers.push(u); }
    }
    return this.injectedTrackers.length;
  }

  /**
   * Last-resort discovery: the torrent named its own tracker(s), announced them, and still has too few peers to
   * sustain a copy. Only now do we ask strangers, because their answers compete with the real swarm for the
   * connection pool. One-shot per torrent: an injected list that also comes up empty must not be retried every
   * tick.
   */
  injectFallbackTrackers(why) {
    if (!this.extrasPending || !this.engine) return false;
    this.extrasPending = false;
    if (!this._appendExtras() || !this.trackersClient) return false;
    util.log('TRACKER RESCUE', 'hash=' + String(this.hash).slice(0, 12), 'peers too thin (' + why + ')',
      'added=' + this.injectedTrackers.length);
    this.trackersClient.setUrls(this.trackers);
    this.trackersClient.poke('rescue');
    return true;
  }

  noteBadPiece(index) {
    this.badPieces++;
    this.markDemand();
    // Hundreds of mismatches means the data is not what we think it is (a corrupted cache file or a
    // swarm lying about the same piece), which is worth reporting instead of looping on forever.
    if (this.badPieces > 500) this.fail(this.badPieces + ' pieces failed their sha1 check');
  }

  _notify() { for (const w of this._waiters.splice(0)) w(); }

  _saveResume() {
    if (!this.map || !this.store) return;
    resumeMod.save(this.engine.dir, this.hash, this.map, this.store.have);
  }

  /* ---------------- streams and reads ---------------- */

  /**
   * Point the selection at a byte position in one file. Every new HTTP read calls this, so a jump to
   * hour one re-points fetching inside the same request — the behaviour stremio's engine gets from
   * `prewarmStream()` plus `select()` on an open-ended Range, and the reason a far seek stops costing
   * the viewer thirty seconds of pieces they were never going to watch again.
   */
  select(fileId, fileOffset, opts) {
    opts = opts || {};
    if (!this.map) return null;
    const f = this.map.fileById.get(Number(fileId));
    if (!f) return null;
    const pos = Math.min(Math.max(0, fileOffset), Math.max(0, f.size - 1));
    const torrentPos = f.offset + pos;
    const requestedEnd = typeof opts.windowEndFileOffset === 'number'
      ? f.offset + Math.min(f.size, opts.windowEndFileOffset) : 0;
    const windowEnd = Math.max(torrentPos + PLAYAHEAD_BYTES, requestedEnd);
    const sameFile = this.streams.filter((x) => x.fileId === Number(fileId));
    // A request inside an existing window belongs to that window: moving the head of a window a viewer
    // is watching back to the offset some other reader just asked for is what makes playback starve at a
    // position it already passed.
    let s = sameFile.find((x) => torrentPos >= x.pos && torrentPos < x.windowEnd);
    if (!s) {
      // Otherwise this is a seek: re-point the nearest idle-capable window rather than accumulating one
      // per Range header a player ever sends.
      let nearest = null, nearestGap = Infinity;
      for (const x of sameFile) {
        if (x.readers > 0) continue;
        const gap = Math.abs(x.pos - torrentPos);
        if (gap < nearestGap) { nearest = x; nearestGap = gap; }
      }
      if (nearest && sameFile.length >= MAX_WINDOWS_PER_FILE) s = nearest;
    }
    if (s) {
      // Re-pointing the head of a window is what a seek means. It is refused only while a reader sits in
      // that window behind the new position, because dropping the old position mid-read starves them.
      if (!s.readers || torrentPos > s.pos) s.pos = torrentPos;
      s.windowEnd = Math.max(s.windowEnd, windowEnd);
      s.lastUse = Date.now();
    } else {
      s = new Stream(Number(fileId), torrentPos, windowEnd, PRI_PLAY);
      this.streams.push(s);
    }
    if (typeof opts.prio === 'number' && Number.isFinite(opts.prio)) {
      s.prio = Math.max(0, Math.min(PRI_CRITICAL, Math.round(opts.prio)));
    }
    this.markDemand();
    return s;
  }

  dropIdleStreams() {
    if (!this.streams.length) return;
    const now = Date.now();
    const keep = this.streams.filter((s) => s.readers > 0 || now - s.lastUse < STREAM_IDLE_MS);
    if (keep.length !== this.streams.length) { this.streams = keep; this.markDemand(); }
  }

  /**
   * Serve one window of a file: file bytes [fileOffset, fileOffset+length), once every piece inside it is
   * verified. Resolves with `error` when the wait budget runs out — reported to the player as a short
   * body, not as corrupt data, because the pieces are still arriving and the player will ask again.
   */
  async readWindow(fileId, fileOffset, length, opts) {
    opts = opts || {};
    if (this.state === 'error') return { error: this.error };
    if (this.state !== 'ready' || !this.map) return { error: this.error || 'metadata not resolved yet' };
    const f = this.map.fileById.get(Number(fileId));
    if (!f) return { error: 'no such file id in this torrent: ' + fileId };
    const start = Math.max(0, fileOffset);
    const end = Math.min(f.size, fileOffset + length);
    if (end <= start) return { error: 'range lies outside the file' };
    const tStart = f.offset + start;
    const tEnd = f.offset + end;
    const s = this.select(fileId, start, { windowEndFileOffset: end, prio: opts.prio });
    if (!s) return { error: 'bad file id' };
    if (!this.live) this.wake();
    if (!this._firstRequestAt) this._firstRequestAt = Date.now();
    const deadline = Date.now() + (opts.timeoutMs || READ_WAIT_MS);
    for (;;) {
      // Best-effort prefix: whatever is verified from this position onward answers now, so a hole further
      // into the window delays only the bytes behind it.
      const invalidated = this.store.invalidated;
      const buf = this.store.readRun(tStart, tEnd);
      if (this.store.invalidated !== invalidated) this.markDemand();
      this.stats.windows++;
      if (buf) return { buffer: buf, fileOffset: start, length: buf.length };
      const missing = this.map.piecesForRange(tStart, tEnd).filter((p) => !this.store.has(p.index));
      if (!missing.length) return { error: 'the cache could not answer a covered range' };
      if (Date.now() > deadline) {
        this.stats.slowWaits++;
        return {
          error: 'pieces are not arriving',
          missingPieces: missing.length,
          peers: this.swarm ? this.swarm.liveCount() : 0,
          wanted: this.wantedCount(),
        };
      }
      this.stats.waits++;
      await this._sleep(Math.min(250, Math.max(20, deadline - Date.now())));
    }
  }

  /** Wait either for the next verification notification or for a short poll, whichever comes first. */
  _sleep(ms) {
    return new Promise((res) => {
      const timer = setTimeout(() => {
        const i = this._waiters.indexOf(res);
        if (i >= 0) this._waiters.splice(i, 1);
        res();
      }, ms);
      if (timer.unref) timer.unref();
      this._waiters.push(res);
    });
  }

  /* ---------------- web seeds (BEP 19, plain GET with Range) ---------------- */

  _startWebseeds() {
    if (this.webseedTimer) return;
    this.webCursor = this.webCursor || new Map(); // url+fileId -> next file offset to ask for
    const timer = setInterval(() => this._webseedStep(), 2000);
    if (timer.unref) timer.unref();
    this.webseedTimer = timer;
  }

  /**
   * Pull a few wanted pieces over HTTP from a BEP 19 web seed. The wanted list is the same one peers are
   * served from, so a mirror only ever fetches what a viewer is about to need — which is the point: an
   * indexer that ships an `ws=` hint usually has a fast server and no peers at all, and rarest-first would
   * spend the whole budget on pieces nobody is watching yet.
   */
  async _webseedStep() {
    if (!this.map || !this.swarm || !this.webseeds.length) return;
    const wanted = this.wantedQueue();
    if (!wanted.length) return;
    // Rotate across seeds so a dead mirror costs one step, not the torrent.
    const url = this.webseeds[(this._wsCursor = (this._wsCursor || 0) + 1) % this.webseeds.length];
    let fetched = 0;
    for (const item of wanted) {
      if (fetched >= WEBSEED_PIECES_PER_STEP) break;
      const index = item.index;
      if (!index && index !== 0 || this.store.has(index)) continue;
      // A piece can straddle a file boundary in a multi-file torrent, and an HTTP seed serves whole files,
      // so each span is fetched from the file it belongs to and reassembled at its torrent offset.
      for (const sp of this.map.spansOfPiece(index)) {
        const body = await fetchRange(joinSeed(url, sp.path), sp.fileOffset, sp.length);
        if (!body) break;            // this mirror does not carry that file: stop, rotate next step
        this.swarm.fillSpan(this.map.offsetOfPiece(index) + sp.bufOffset, body);
      }
      if (this.store.has(index)) fetched++;
      else break;                    // seeds are sequential mirrors; do not skip ahead past a hole
      this.markDemand();
      this._notify();
    }
  }

  /* ---------------- status for the hub's API ---------------- */

  /**
   * The record core/gateway.js parses. Field names come from what that file reads — `file_stats` with
   * `id`/`path`/`length`, `stat_string`, `total_peers`, `torrent_size` — and nothing is invented: an
   * engine that answers with its own vocabulary is a hub that silently stops finding playable copies.
   */
  record() {
    // Both size names on purpose: gateway.js reads `file_stats[].size` first and `.length` as a fallback,
    // because TorrServer uses one while running and the other in its stored record. Answering with only one
    // is how a warm hash starts looking empty after an engine restart.
    const files = this.map ? this.map.files.map((f) => {
      const info = { id: f.id, path: f.path, length: f.size, size: f.size };
      if (!this.store || f.size <= 0) return info;
      const cap = Math.min(f.offset + f.size, f.offset + 8 * 1048576);
      let end = f.offset;
      for (let piece = this.map.firstPieceOf(f.offset); piece <= this.map.lastPieceOf(cap); piece++) {
        if (!this.store.has(piece)) break;
        end = Math.min(cap, this.map.offsetOfPiece(piece) + this.map.lenOfPiece(piece));
      }
      if (end > f.offset) info.scenix_head_bytes = end - f.offset;
      return info;
    }) : [];
    const peers = this.swarm ? this.swarm.liveCount() : 0;
    const have = this.store ? this.store.haveCount() : 0;
    const progress = this.map ? (have / this.map.pieceCount) * 100 : 0;
    let stat;
    if (this.state === 'error') stat = 'Torrent error: ' + (this.error || '');
    else if (this.state === 'metadata') stat = 'Torrent getting info';
    else stat = progress >= 100 ? 'Torrent seeding' : 'Torrent working';
    const rec = {
      name: this.name, hash: this.hash,
      length: this.map ? this.map.totalLength : 0,
      torrent_size: this.map ? this.map.totalLength : 0,
      files, file_stats: files,
      progress: Math.round(progress * 10) / 10,
      stat_string: stat,
      // gateway.js reads `total_peers` as the health signal (that API version has no connected_seeders),
      // so report the live swarm count rather than a tracker's minutes-old seeder figure.
      total_peers: peers,
      seeders: this.swarm ? this.swarm.seedersConnected() : 0,
      download_rate: this.swarm ? Math.round(this.swarm.rate) : 0,
      upload_rate: this.swarm ? Math.round(this.swarm.uploaded / Math.max(1, (Date.now() - this.addedAt) / 1000)) : 0,
      added_at: Math.floor(this.addedAt / 1000),
      connected_to_tracker: !!(this.trackersClient && this.trackersClient.health().some((t) => t.ok)),
      save_to_db: true,
    };
    if (this.error) rec.error = this.error;
    // Our own diagnostics live under one namespaced key so nothing in the hub can mistake them for
    // TorrServer fields: how long metadata took, what was resumed, why a copy is not arriving.
    rec.scenix = {
      state: this.state, live: this.live, metadataMs: this.stats.metadataMs, firstByteMs: this.stats.firstByteMs,
      resumedPieces: this.stats.resumedPieces, havePieces: have, pieceCount: this.map ? this.map.pieceCount : 0,
      pieceLen: this.map ? this.map.pieceLen : 0, wanted: this.wantedQueue().length,
      streams: this.streams.map((s) => ({ id: s.id, fileId: s.fileId, pos: s.pos, readers: s.readers, bytesServed: s.bytesServed })),
      badPieces: this.badPieces, waits: this.stats.waits, slowWaits: this.stats.slowWaits,
      trackers: this.trackersClient ? this.trackersClient.health() : [],
      webseeds: this.webseeds.length,
      swarm: this.swarm ? this.swarm.health() : null,
    };
    return rec;
  }
}

function parsePeerHints(list) {
  const out = [];
  for (const s of list) {
    const m = /^(\d+\.\d+\.\d+\.\d+):(\d+)$/.exec(String(s));
    if (m) out.push({ ip: m[1], port: Number(m[2]) });
  }
  return out;
}

/** BEP 19: the seed URL is a directory, the file inside the torrent is appended to it. */
function joinSeed(url, filePath) {
  const parts = String(filePath).split('/').map((p) => encodeURIComponent(p));
  return String(url).replace(/\/+$/, '') + '/' + parts.join('/');
}

/** One ranged GET from a web seed. Null on any failure: seeds are optional, never fatal. */
function fetchRange(url, offset, len) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (e) { return resolve(null); }
    const lib = u.protocol === 'https:' ? require('https') : require('http');
    const req = lib.get(u, { timeout: 15000, headers: { Range: 'bytes=' + offset + '-' + (offset + len - 1) } }, (res) => {
      if (res.statusCode !== 206 && res.statusCode !== 200) { res.resume(); return resolve(null); }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        // A server that ignored the Range header sent the file from byte 0; honouring it mid-file would
        // write the wrong bytes into the cache and fail every sha1 after it.
        if (res.statusCode === 200 && offset !== 0) return resolve(null);
        resolve(body);
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

/* ---------------- the engine: many torrents at once ---------------- */

class EngineFS {
  constructor(opts) {
    opts = opts || {};
    this.dir = cachedir.ensureDir(opts.dir || cachedir.CACHE_DIR);
    this.torrents = new Map();   // hash -> Torrent: metadata known, cache present, swarm maybe quiet
    this.listenPort = opts.listenPort || LISTEN_PORT;
    this.trackerKey = util.randomToken(4).readUInt32BE(0);
    // How far a metadata-complete torrent with nobody watching pulls from piece 0, so that the first press
    // finds pieces instead of starting from zero. `ENGINE_BACKGROUND_MB` is the authoritative budget, because
    // this queue only exists once the info dictionary has arrived and the piece length is therefore known:
    // measured on Debian's netinst copy (262,144 B pieces) an unattended 60 s pull delivered 95 MB and the
    // first press was served in 3 ms, while on a 4 MiB-piece movie the same rule asked for 2 GB. Bytes are what
    // the hub reasons about — its definition of a ready copy is PREBUFFER_MIN_BYTES = 8 MB in core/readahead.js
    // and this engine's own play-ahead is PLAYAHEAD_BYTES = 32 MB — so the default is two play-ahead windows.
    // The piece-denominated form keeps exactly one job: bounding the number of cache *entries* the pre-roll
    // opens, which matters only for torrents with absurdly small pieces (a 4 KiB-piece torrent would otherwise
    // want 16,384 files for the same 64 MB). It is a ceiling, never the budget.
    this.backgroundMB = util.num('ENGINE_BACKGROUND_MB', 64, 0, 4096);
    this.backgroundPieces = util.num('ENGINE_BACKGROUND_PIECES', 4096, 0, 65536);
    this.dht = null;
    this.server = null;
    this.startedAt = Date.now();
    this._housekeeping();
  }

  /**
   * Bind the inbound port and start the DHT node. Both are optional in the strict sense: with no port we
   * only ever get the peers we dial, and with no DHT a magnet whose trackers are dead has no second
   * source. Failure of either is logged, never fatal — an engine that refuses to start because 6881 was
   * taken by another client on the box would be worse than one that runs outbound-only.
   */
  /**
   * Bind the inbound BitTorrent listeners. A hub started twice on one machine, or a machine already running
   * another client, has 6881 taken; refusing to start there would be silly, because the port only decides
   * whether other peers can dial us. So the configured port is tried once and an ephemeral one is adopted on
   * failure — and the DHT binds the same socket port, since BEP 5 assumes one UDP port for both.
   */
  async listen() {
    const net = require('net');
    const bindTcp = (port) => new Promise((resolve) => {
      const s = net.createServer((sock) => this._incoming(sock));
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (err) { try { s.close(); } catch (e) { /* never opened */ } resolve({ error: err.message || String(err) }); return; }
        s.removeAllListeners('error');
        s.on('error', (e) => { this.listenError = e.message; });
        let got = port;
        try { got = s.address().port; } catch (e) { /* not listening yet */ }
        resolve({ server: s, port: got });
      };
      s.once('listening', () => finish(null));
      s.once('error', (e) => finish(e));
      setTimeout(() => finish(new Error('listen timed out')), 2000);
      try { s.listen(port, '0.0.0.0'); } catch (e) { finish(e); }
    });
    let tcp = await bindTcp(this.listenPort);
    if (tcp.error) {
      util.log('LISTEN RETRY', 'port=' + this.listenPort, tcp.error, '-> ephemeral');
      tcp = await bindTcp(0);
    }
    if (tcp.error) this.listenError = tcp.error;
    else { this.server = tcp.server; this.listenPort = tcp.port; }

    if (util.flag('ENGINE_DHT', true)) {
      const d = new dhtMod.DHT({ port: this.listenPort, peerId: util.PEER_ID });
      const r = await d.start();
      if (!r.ok) util.log('DHT START FAIL', r.error || 'unknown');
      else util.log('DHT UP', 'port=' + d.boundPort, 'bootstrap=' + (r.bootstrap || 0));
      this.dht = d;
    }
    return { port: this.listenPort, error: this.listenError || null, dht: !!this.dht };
  }

  /**
   * A peer dialing us in. The handshake carries the info hash, which is how an inbound socket is routed
   * to the right torrent — read here, then handed to the swarm so the protocol handling stays in one
   * place and the two connection directions behave identically.
   */
  _incoming(sock) {
    sock.setTimeout(peerwire.CONNECT_TIMEOUT_MS);
    let head = Buffer.alloc(0);
    const onData = (chunk) => {
      head = head.length ? Buffer.concat([head, chunk]) : chunk;
      if (head.length < 68) {
        if (head.length > 4096) { sock.destroy(); } // not a BitTorrent handshake at all
        return;
      }
      sock.removeListener('data', onData);
      sock.setTimeout(0);
      const ih = head.slice(28, 48).toString('hex');
      const t = this.torrents.get(ih);
      if (!t || !t.swarm) { try { sock.destroy(); } catch (e) { /* gone */ } return; }
      const rest = head.slice(68);
      const peer = t.swarm.accept(sock.remoteAddress, sock.remotePort, sock, rest);
      if (peer && t.map) t.swarm._fillPeer(peer);
    };
    sock.on('data', onData);
    sock.on('error', () => { try { sock.destroy(); } catch (e) { /* already gone */ } });
  }

  liveSwarmCount() {
    let n = 0;
    for (const [, t] of this.torrents) if (t.live) n++;
    return n;
  }

  /** Cap concurrent swarms; the coldest torrent without a reader is put to sleep first. */
  makeRoomFor(t) {
    let n = this.liveSwarmCount();
    if (n < MAX_LIVE) return;
    const live = Array.from(this.torrents.values())
      .filter((x) => x.live && x !== t && !x.streams.some((s) => s.readers > 0));
    live.sort((a, b) => a.lastUse - b.lastUse);
    while (n >= MAX_LIVE && live.length) { live.shift().goIdle('over the live torrent cap'); n--; }
  }

  add(linkOrHash) {
    const parsed = magnet.parseMagnet(linkOrHash);
    if (!parsed.hash) return { error: parsed.error || 'unparsable link' };
    const existing = this.torrents.get(parsed.hash);
    if (existing) {
      // Re-adding is how core/gateway.js keeps a copy warm; it must be free and idempotent, because that
      // call comes in on a two-minute timer for every watched torrent.
      existing.lastUse = Date.now();
      if (existing.state === 'ready') existing.wake();
      else if (existing.state === 'metadata') existing.begin();
      return { hash: parsed.hash, state: existing.state, resumed: true };
    }
    const t = new Torrent(this, linkOrHash, parsed);
    this.torrents.set(parsed.hash, t);
    const cachedInfo = cachedir.readInfo(this.dir, parsed.hash);
    if (cachedInfo && t.state === 'metadata') t.gotInfo(cachedInfo, true);
    if (t.state !== 'error') t.begin();
    return { hash: parsed.hash, state: t.state, error: t.error || undefined };
  }

  /** Take the raw bytes of a .torrent file posted by a client that has one. */
  addTorrentFile(hash, buf) {
    const h = String(hash || '').toLowerCase();
    let t = h ? this.torrents.get(h) : null;
    if (!t) {
      let meta;
      try { meta = metainfo.parseTorrent(buf); } catch (e) { return { error: e.message }; }
      t = new Torrent(this, meta.infoHash, magnet.parseMagnet(meta.infoHash));
      this.torrents.set(meta.infoHash, t);
      this.addTorrentFile.meta = meta;
      return this.addTorrentFile(meta.infoHash, buf);
    }
    return t.adoptTorrentFile(buf) ? { hash: t.hash, state: t.state } : { error: t.error };
  }

  get(hash) { return this.torrents.get(String(hash || '').trim().toLowerCase()) || null; }

  remove(hash) {
    const t = this.get(hash);
    if (!t) return false;
    t.destroy();
    this.torrents.delete(t.hash);
    return true;
  }

  list() { return Array.from(this.torrents.values()); }

  /** Housekeeping every ten seconds: idle streams, idle torrents, failed torrents, cache sweep. */
  _housekeeping() {
    const timer = setInterval(() => {
      for (const [h, t] of this.torrents) {
        t.dropIdleStreams();
        if (t.state === 'metadata') {
          if (Date.now() > t._metaDeadline && !t.map) {
            // Not a verdict on the torrent — the swarm simply never answered. gateway.js treats
            // "getting info" as warming and asks again, which is the behaviour we want to keep.
            t.error = 'no peer in this swarm had the metadata within ' + Math.round(METADATA_BUDGET_MS / 1000) + 's ('
              + (t.swarm ? t.swarm.liveCount() : 0) + ' peers, ' + t.trackers.length + ' trackers)';
          }
        } else if (t.live) {
          const lastUse = Math.max(t.lastUse, ...t.streams.map((s) => s.lastUse), 0);
          const idleFor = Date.now() - lastUse;
          const reading = t.streams.some((s) => s.readers > 0);
          if (!reading && !t.streams.length && idleFor > TORRENT_IDLE_MS) t.goIdle('no reader for ' + Math.round(idleFor / 1000) + 's');
        } else if (t.state === 'error' && Date.now() - (t.errorAt || 0) > ERROR_TTL_MS) {
          this.torrents.delete(h);
        }
      }
      const removed = cachedir.sweep(this.dir, () => Array.from(this.torrents.values()).filter((x) => x.live).map((x) => x.hash));
      for (const r of removed) util.log('CACHE EVICT', 'hash=' + r.hash, 'mb=' + r.mb, 'ageMin=' + r.ageMin);
    }, 10000);
    if (timer.unref) timer.unref();
  }

  /** Engine-wide health, answered by `GET /` next to the version fields gateway.js probes. */
  status() {
    const live = this.list().filter((t) => t.live);
    const u = cachedir.usage(this.dir);
    return {
      engine: 'builtin',
      version: BUILTIN_VERSION,
      dir: this.dir,
      startedAt: new Date(this.startedAt).toISOString(),
      cacheBytes: u.total,
      cacheFiles: u.files.length,
      maxCacheMB: Math.round(cachedir.MAX_BYTES / 1048576),
      torrents: this.torrents.size,
      live: live.length,
      peers: live.reduce((s, t) => s + (t.swarm ? t.swarm.liveCount() : 0), 0),
      downloaded: live.reduce((s, t) => s + (t.swarm ? t.swarm.downloaded : 0), 0),
      maxLive: MAX_LIVE,
      listenPort: this.listenPort,
      listenError: this.listenError || null,
      dht: this.dht ? this.dht.health() : { running: false, note: 'ENGINE_DHT=off' },
      caps: {
        maxConnections: swarmMod.MAX_CONNECTIONS, minConnections: swarmMod.MIN_CONNECTIONS,
        softCapBps: swarmMod.SOFT_CAP_BPS, hardCapBps: swarmMod.HARD_CAP_BPS,
        endgamePieces: swarmMod.ENDGAME_PIECES, playaheadBytes: PLAYAHEAD_BYTES,
        criticalBytes: CRITICAL_BYTES, readTimeoutMs: READ_WAIT_MS, windowBytes: WINDOW_BYTES,
      },
    };
  }

  close() {
    for (const [, t] of this.torrents) t.destroy();
    if (this.dht) this.dht.stop();
    if (this.server) this.server.close();
  }
}

module.exports = {
  Torrent, EngineFS, BUILTIN_VERSION, Stream,
  PLAYAHEAD_BYTES, CRITICAL_BYTES, READ_WAIT_MS, WINDOW_BYTES, MAX_LIVE, TORRENT_IDLE_MS, STREAM_IDLE_MS,
  MIN_PEERS_FOR_STABLE, LISTEN_PORT, joinSeed,
};
