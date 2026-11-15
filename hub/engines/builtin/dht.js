'use strict';
/*
 * engines/builtin/dht.js — BEP 5 distributed hash table: finding peers with no tracker at all.
 *
 * Why this exists: two paths into this engine carry no usable tracker. A magnet whose trackers are all
 * dead (common for older torrentio copies), and the bare info hash core/gateway.js passes when an addon
 * gives only `infoHash` — TorrServer resolves those over the DHT, and if the built-in engine cannot,
 * those copies simply stop being playable. The lead's benchmark settles it too: stremio-server runs its
 * torrent engine with `dht:<hash>` inside peerSearch even though its plain defaults disable DHT, i.e.
 * production streaming depends on the DHT for exactly the cold copies that matter here.
 *
 * What is implemented, and what is not, in plain terms:
 *  - find_node / get_peers / announce_peer as a client, plus polite answers to inbound queries so the
 *    node we are contributes rather than only consumes (a network of only-takers stops answering).
 *  - one UDP socket shared by every torrent in the process, bound to the same port as the TCP listener,
 *    which is what makes a single direct UDP hole-punch enough for peers to dial us back.
 *  - a flat routing table (map of node id -> address) instead of proper k-buckets. With the ~1 k nodes
 *    a lookup touches, XOR-sorted selection from a capped map costs microseconds and behaves the same;
 *    k-bucket bookkeeping would be the larger risk of the two.
 *  - IPv4 only. Every query carries a 4-byte `ip`, so an IPv6-only tracker or node is passed over —
 *    stated in docs/plans/builtin-engine.md as a known limit rather than discovered by a viewer.
 */

const crypto = require('crypto');
const dgram = require('dgram');
const dns = require('dns');

const bencode = require('./bencode');
const util = require('./util');

/**
 * BEP 5's compact node list: repeated 26-byte records of (20-byte node id, 4-byte IPv4, 2-byte port).
 * Shared by the bootstrap seeding and every lookup, because a reply whose nodes we failed to store is a
 * reply that cost a round trip and taught us nothing.
 */
function parseCompactNodes(buf) {
  const out = [];
  if (!Buffer.isBuffer(buf)) return out;
  for (let i = 0; i + 26 <= buf.length; i += 26) {
    const ip = buf[i + 20] + '.' + buf[i + 21] + '.' + buf[i + 22] + '.' + buf[i + 23];
    if (ip.startsWith('0.')) continue;
    out.push({ id: buf.slice(i, i + 20), ip, port: buf.readUInt16BE(i + 24) });
  }
  return out;
}

/** Bencoded strings decode to Buffers; every comparison against one goes through here. */
function strval(v) { return Buffer.isBuffer(v) ? v.toString('latin1') : (v === undefined || v === null ? '' : String(v)); }


// Public DHT introducers. Several are needed: any one of them can be down, and the whole bootstrap
// failing is what makes a magnet with dead trackers unplayable.
const BOOTSTRAP = String(process.env.ENGINE_DHT_BOOTSTRAP || 'router.bittorrent.com:6881,router.utorrent.com:6881,dht.transmissionbt.com:6881,dht.libtorrent.org:25401,dht.aelitis.com:6881')
  .split(',').map((s) => s.trim()).filter(Boolean);

// Three queries in flight is the spec's alpha; more does not find nodes faster because each reply points
// at the same closer set, it just spends the timeout budget.
const ALPHA = util.num('ENGINE_DHT_ALPHA', 3, 1, 10);
const K = 8;                 // nodes per reply, per BEP 5
// If the routing table is still empty this long after startup, re-seed from the introducers: a first
// attempt lost to a transient UDP drop otherwise leaves the node permanently deaf until a lookup forces it.
const RESEED_MS = util.num('ENGINE_DHT_RESEED_MS', 30000, 5000, 600000);
// A Kademlia table is only worth querying once it holds more than a handful of nodes.
const MIN_TABLE_NODES = util.num('ENGINE_DHT_MIN_TABLE_NODES', 60, 8, 500);
const MAX_NODES = 2000;      // routing table cap: beyond this, replacing the least-seen node is fine
const LOOKUP_TIMEOUT_MS = util.num('ENGINE_DHT_LOOKUP_MS', 12000, 1000, 60000);
const QUERY_TIMEOUT_MS = 3000;
// Re-lookup while a torrent is live: peers leave a swarm mid-film, and the tracker is often the only
// other source. stremio's engine keeps refilling its peer pool for the same reason (peerSearch max 150).
const RELOOKUP_MS = util.num('ENGINE_DHT_RELOOKUP_MS', 5 * 60e3, 30000, 3600e3);
const TARGET_PEERS = util.num('ENGINE_DHT_TARGET_PEERS', 40, 5, 200);

/** XOR distance between two 20-byte ids, compared as bytes (closer = smaller). */
function distance(a, b) {
  const out = Buffer.allocUnsafe(20);
  for (let i = 0; i < 20; i++) out[i] = a[i] ^ b[i];
  return out;
}
function cmpDist(x, y) { return Buffer.compare(x, y); }

class DHT {
  constructor(opts) {
    opts = opts || {};
    this.port = opts.port || 6881;
    this.peerId = opts.peerId || util.PEER_ID;
    this.nodeId = crypto.randomBytes(20);           // our DHT identity, random per process
    this.nodes = new Map();                          // hex node id -> {id, ip, port, seen}
    this.queries = new Map();                        // transaction -> {resolvers, startedAt, kind}
    this.sock = null;
    this.running = false;
    this.startedAt = 0;
    this.lookups = new Map();                        // hex info hash -> {timer, lastAt, peers}
    this.token = util.randomToken(4);                // echoed to responders so they can announce to us
    this.stats = { sent: 0, recv: 0, replies: 0, errors: 0, malformed: 0, announced: 0 };
  }

  /** Bind the socket and seed the routing table from the bootstrap nodes. Never throws. */
  async start() {
    if (this.running) return { ok: true };
    try {
      // A DHT socket that failed to bind and is reported as "running" is worse than one that says it failed:
      // every lookup then sends into a closed socket. Bind errors arrive as events, not throws, so the wait
      // has to watch for both, and a taken port retries ephemeral rather than giving up on BEP 5 — bare-hash
      // magnets have nothing else.
      let sock = null;
      let bindErr = null;
      for (const candidate of [this.port, 0]) {
        sock = dgram.createSocket('udp4');
        sock.on('message', (msg, rinfo) => this._onMessage(msg, rinfo));
        bindErr = await new Promise((res) => {
          let settled = false;
          const done = (err) => { if (!settled) { settled = true; res(err); } };
          sock.once('listening', () => done(null));
          sock.once('error', (e) => done(e));
          setTimeout(() => done(new Error('DHT bind timed out')), 1500);
          try { sock.bind(candidate, '0.0.0.0'); } catch (e) { done(e); }
        });
        if (!bindErr) break;
        try { sock.close(); } catch (e) { /* never bound */ }
        sock = null;
      }
      if (!sock) return { ok: false, error: (bindErr && bindErr.message) || 'DHT could not bind a UDP port' };
      sock.on('error', (e) => { this.lastError = e.message; });
      try { this.boundPort = sock.address().port; } catch (e) { /* not listening yet */ }
      this.sock = sock;
      this.running = true;
      this.startedAt = Date.now();
      const addrs = await this._resolveBootstrap();
      // A find_node against each introducer is what turns "we know a name" into "we know the network";
      // without it the first lookup for every torrent restarts from zero.
      for (const a of addrs) {
        this._sendQuery('find_node', { id: this.nodeId, target: this.nodeId }, a, (r) => {
          // The introducer answers with the K nodes closest to *us*. Storing them is the whole point of the
          // bootstrap query: without it the routing table stays empty and every torrent lookup starts over
          // from five hostnames, which is how a "running" DHT ends up finding nobody.
          if (!r) return;
          for (const n of parseCompactNodes(r.nodes)) this._addNode(n.id, n.ip, n.port);
        });
      }
      // A node whose first attempts were all lost (a WiFi handover, a resolver that was cold) would otherwise
      // stay deaf forever: every later lookup starts from an empty table and gives up. Re-seeding costs three
      // packets and only runs while the table is still empty.
      const reseed = setInterval(() => {
        // Re-seed until the routing table is actually usable. Stopping at the first node that answered left
        // a table of four or seventeen, which cannot route a get_peers anywhere useful and made DHT a no-op
        // for every single-tracker torrent — exactly the magnets hub copies arrive with.
        if (this.nodes.size >= MIN_TABLE_NODES || !addrs.length) return;
        for (const a of addrs.slice(0, 3)) {
          this._sendQuery('find_node', { id: this.nodeId, target: this.nodeId }, a, (r) => {
            if (!r) return;
            for (const n of parseCompactNodes(r.nodes)) this._addNode(n.id, n.ip, n.port);
          });
        }
      }, RESEED_MS);
      if (reseed.unref) reseed.unref();
      this.reseedTimer = reseed;
      return { ok: true, bootstrap: addrs.length };
    } catch (e) {
      this.lastError = e.message;
      return { ok: false, error: e.message };
    }
  }

  async _resolveBootstrap() {
    const out = [];
    for (const spec of BOOTSTRAP) {
      const m = /^([^:]+):(\d+)$/.exec(spec);
      if (!m) continue;
      try {
        const r = await new Promise((res, rej) => dns.lookup(m[1], { family: 4 }, (e, a) => (e ? rej(e) : res(a))));
        out.push({ ip: r.address || r, port: Number(m[2]) });
      } catch (e) { /* that introducer is not resolvable right now */ }
    }
    return out;
  }

  stop() {
    for (const [, l] of this.lookups) if (l.timer) clearTimeout(l.timer);
    this.lookups.clear();
    if (this.reseedTimer) { clearInterval(this.reseedTimer); this.reseedTimer = null; }
    if (this.sock) { try { this.sock.close(); } catch (e) { /* already closed */ } }
    this.sock = null;
    this.running = false;
  }

  _addNode(idBuf, ip, port) {
    if (!idBuf || idBuf.length !== 20 || !ip || !port) return;
    if (Buffer.compare(idBuf, this.nodeId) === 0) return; // ourselves
    const k = idBuf.toString('hex');
    if (!this.nodes.has(k) && this.nodes.size >= MAX_NODES) {
      // Cap the table by dropping whoever we have not heard from lately; the lookup ordering does the
      // rest, and an unbounded table is how a long-lived node slowly eats its own heap.
      let oldest = null;
      for (const [kk, v] of this.nodes) if (!oldest || v.seen < oldest.v.seen) oldest = { k: kk, v };
      if (oldest) this.nodes.delete(oldest.k);
    }
    this.nodes.set(k, { id: idBuf, ip, port, seen: Date.now() });
  }

  /** The K nodes in our table closest to `target`. */
  closest(target, n) {
    const list = [];
    for (const v of this.nodes.values()) list.push({ v, d: distance(v.id, target) });
    list.sort((a, b) => cmpDist(a.d, b.d));
    return list.slice(0, n || K).map((x) => x.v);
  }

  /** Compact node list (BEP 2 form): 26 bytes per node — 20 id, 4 ip, 2 port. */
  _compactNodes(target) {
    const near = this.closest(target, K);
    const b = Buffer.alloc(near.length * 26);
    let o = 0;
    for (const v of near) {
      v.id.copy(b, o); o += 20;
      const parts = v.ip.split('.').map(Number);
      b[o++] = parts[0]; b[o++] = parts[1]; b[o++] = parts[2]; b[o++] = parts[3];
      b.writeUInt16BE(v.port, o); o += 2;
    }
    return b;
  }

  static compactPeers(buf) {
    const out = [];
    if (!Buffer.isBuffer(buf)) return out;
    // Whole records only; see trackers.compactPeers for the crash this off-by-one used to cause.
    for (let i = 0; i + 6 <= buf.length; i += 6) {
      const ip = buf[i] + '.' + buf[i + 1] + '.' + buf[i + 2] + '.' + buf[i + 3];
      const port = buf.readUInt16BE(i + 4);
      if (port > 0 && ip !== '0.0.0.0') out.push({ ip, port });
    }
    return out;
  }

  _sendQuery(q, args, node, onReply) {
    if (!this.running || !node) return null;
    const t = crypto.randomBytes(3).toString('hex'); // 3-char transaction id, per spec
    const msg = bencode.encode({ t, y: 'q', q, a: args });
    const rec = { startedAt: Date.now(), onReply, node };
    this.queries.set(t, rec);
    const timer = setTimeout(() => {
      if (this.queries.delete(t)) onReply(null); // no reply: the caller drops this node from the round
    }, QUERY_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    rec.timer = timer;
    try { this.sock.send(msg, 0, msg.length, node.port, node.ip); this.stats.sent++; } catch (e) { clearTimeout(timer); this.queries.delete(t); }
    return t;
  }

  _reply(r, to) {
    if (!this.running) return;
    try { this.sock.send(r, 0, r.length, to.port, to.ip); } catch (e) { /* socket closed */ }
  }

  _onMessage(msg, rinfo) {
    this.stats.recv++;
    let m;
    try { m = bencode.decodeAll(msg); } catch (e) { this.stats.malformed++; return; }
    if (!m || !m.t || !m.y) { this.stats.malformed++; return; }
    // Bencoded strings come back as Buffers, and `===` on two Buffers is reference equality: comparing a
    // decoded message type to a string literal classifies every valid reply as malformed, which is how a
    // DHT that receives real answers ends up knowing zero nodes.
    const t = strval(m.t), y = strval(m.y);
    if (y === 'r') {
      const q = this.queries.get(t);
      this.stats.replies++;
      if (q) {
        clearTimeout(q.timer);
        this.queries.delete(t);
        q.onReply(m.r || {}, rinfo);
      }
      return;
    }
    if (y === 'q') return this._onQuery(t, m, rinfo);
    if (y === 'e') {
      // A DHT error reply says why a node refused us (usually a malformed argument); keeping the text is the
      // only way to tell "this network is hostile to us" from "our query is wrong".
      this.stats.errors++;
      const e = Array.isArray(m.e) ? (Buffer.isBuffer(m.e[1]) ? m.e[1].toString('utf8') : String(m.e[1] == null ? '' : m.e[1])) : '';
      if (e) this.lastError = 'dht: ' + e.slice(0, 160);
      return;
    }
    this.stats.malformed++;
  }

  /** Answer inbound queries: cheap, and it is what makes our node useful to the network. */
  _onQuery(t, m, rinfo) {
    const a = m.a || {};
    const from = { id: Buffer.isBuffer(a.id) ? a.id : null, ip: rinfo.address, port: rinfo.port };
    if (from.id) this._addNode(from.id, rinfo.ip, rinfo.port);
    const qname = strval(m.q);
    let r = { id: this.nodeId };
    if (qname === 'ping') { /* nothing to add */ } else if (qname === 'find_node') {
      r.nodes = this._compactNodes(Buffer.isBuffer(a.target) ? a.target : this.nodeId);
    } else if (qname === 'get_peers') {
      r.tokens = [this.token];
      r.nodes = this._compactNodes(Buffer.isBuffer(a.info_hash) ? a.info_hash : this.nodeId);
    } else if (qname === 'announce_peer') {
      // A remote node telling us where it is, for a hash we care about. We do not store a peer table
      // for other people's hashes; the value of answering is the routing-table entry it earns us.
      if (Buffer.isBuffer(a.info_hash)) this._addNode(from.id, rinfo.address, Number(a.port) || rinfo.port);
    } else {
      const err = bencode.encode({ t, y: 'e', e: [203, 'Method not implemented'] });
      return this._reply(err, rinfo);
    }
    this._reply(bencode.encode({ t, y: 'r', r }), rinfo);
  }

  /**
   * Iterative get_peers for one info hash. Resolves with whatever peers were found — an empty list is a
   * normal answer for a dead torrent and must not be treated as an error by the caller.
   */
  lookup(infoHashBuf, opts) {
    opts = opts || {};
    if (!this.running) return Promise.resolve({ peers: [], error: 'dht not running' });
    const target = infoHashBuf;
    const deadline = Date.now() + (opts.timeoutMs || LOOKUP_TIMEOUT_MS);
    const seed = this.closest(target, 16);
    const candidates = (seed.length ? seed : Array.from(this.nodes.values()).slice(0, 16)).map((v) => ({ v, d: distance(v.id, target), tried: false }));
    for (const b of BOOTSTRAP) void b; // bootstrap nodes are already in the table after start()
    const seenNodes = new Set(candidates.map((c) => c.v.ip + ':' + c.v.port));
    const peers = [];
    const peerKeys = new Set();
    let outstanding = 0;

    return new Promise((resolve) => {
      const finish = (why) => {
        for (const [, q] of this.queries) { /* leave other lookups alone; ours were removed on reply */ }
        resolve({ peers, contacted: candidates.length, reason: why, nodes: this.nodes.size });
      };
      const addPeers = (list) => {
        for (const p of list) {
          const k = p.ip + ':' + p.port;
          if (!peerKeys.has(k)) { peerKeys.add(k); peers.push(p); }
        }
      };
      const step = () => {
        if (peers.length >= TARGET_PEERS || Date.now() > deadline) return finish(peers.length ? 'enough' : 'deadline');
        let launched = 0;
        while (outstanding < ALPHA) {
          const next = candidates.filter((c) => !c.tried).sort((a, b) => cmpDist(a.d, b.d))[0];
          if (!next) break;
          next.tried = true;
          outstanding++; launched++;
          // BEP 5 names this argument `info_hash`, not `target`: `target` belongs to find_node. Sending the
          // wrong key is what made every one of our lookups come back as
          // `missing 'info_hash' key` — the routing table filled, and no node ever answered a question.
          this._sendQuery('get_peers', { id: this.nodeId, info_hash: target }, next.v, (r2) => {
            outstanding--;
            if (r2) {
              if (Buffer.isBuffer(r2.values)) addPeers(DHT.compactPeers(r2.values));
              else if (Array.isArray(r2.values)) { for (const vb of r2.values) if (Buffer.isBuffer(vb)) addPeers(DHT.compactPeers(vb)); }
              for (const n of parseCompactNodes(r2.nodes)) {
                this._addNode(n.id, n.ip, n.port);
                const key = n.ip + ':' + n.port;
                if (!seenNodes.has(key)) {
                  seenNodes.add(key);
                  candidates.push({ v: { id: n.id, ip: n.ip, port: n.port }, d: distance(n.id, target), tried: false });
                }
              }
              // Announce ourselves to whoever gave us a token, so peers can dial back in. Without it we
              // only ever appear in trackers' peer lists. BEP 5 names the field `token` (one Buffer); some
              // older implementations answer with a `tokens` array, so accept either spelling.
              const tok = Buffer.isBuffer(r2.token) ? r2.token : (Array.isArray(r2.tokens) ? r2.tokens[0] : null);
              if (Buffer.isBuffer(tok)) {
                this._sendQuery('announce_peer', { id: this.nodeId, token: tok, info_hash: target, port: opts.announcePort || this.boundPort || this.port }, next.v, () => {});
                this.stats.announced++;
              }
            }
            setImmediate(step);
          });
        }
        if (outstanding === 0 && launched === 0) return finish(peers.length ? 'exhausted' : 'no nodes');
        if (outstanding === 0) setImmediate(step);
      };
      step();
    });
  }

  /**
   * Keep one torrent's peer supply topped up while it is live. The caller passes the callback that
   * receives peers and the interval is ours to choose: a swarm loses and gains members over minutes, and
   * an hourly refresh is what keeps a film from dying when the two tracker peers walk out.
   */
  watch(infoHashBuf, onPeers, opts) {
    const key = infoHashBuf.toString('hex');
    const entry = { timer: null, lastAt: 0, stopped: false };
    this.lookups.set(key, entry);
    const run = async () => {
      if (entry.stopped) return;
      entry.lastAt = Date.now();
      const r = await this.lookup(infoHashBuf, opts);
      if (r.peers.length) onPeers(r.peers);
      // A watch that only reports success leaves no way to see why a magnet sat peerless: the reason
      // ("no nodes", "timeout", "exhausted") plus how many nodes were contacted is the useful half.
      if (opts && opts.onOutcome) opts.onOutcome(r);
      entry.timer = setTimeout(run, RELOOKUP_MS);
      if (entry.timer.unref) entry.timer.unref();
    };
    run();
    // Arrow, not a method shorthand: inside `stop() { … }` the receiver is the handle object, so `this.lookups`
    // was undefined and the first idle of any torrent threw a TypeError out of a timer and killed the engine.
    return {
      stop: () => {
        entry.stopped = true;
        if (entry.timer) clearTimeout(entry.timer);
        this.lookups.delete(key);
      },
    };
  }

  health() {
    return {
      running: this.running, nodes: this.nodes.size, port: this.boundPort || this.port,
      lookups: this.lookups.size, ...this.stats, error: this.lastError || null,
    };
  }
}

module.exports = { DHT, BOOTSTRAP, LOOKUP_TIMEOUT_MS, RELOOKUP_MS, K, ALPHA };
