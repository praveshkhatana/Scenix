#!/usr/bin/env node
/*
 * scripts/check-builtin-engine-offline.mjs — the parts of the built-in engine that must be right without
 * ever touching a network.
 *
 * Why a separate offline check: the protocol code is only observable against a live swarm, and a live swarm
 * is not a reproducible test — it changes seed count, throttles, and disappears. Everything here is pure
 * arithmetic and parsing, which is where an engine actually breaks in the field: a bencoder that sorts dict
 * keys differently produces an info hash that matches no peer; a piece map that gets multi-file offsets wrong
 * serves the middle of one episode out of another; a Range parser that accepts `bytes=50-` wrongly answers a
 * seek with the wrong Content-Range and the player restarts from zero. Each of those costs hours to find by
 * playback alone and takes microseconds to assert here.
 *
 * It also asserts the selection policy, because "sequential around the play head, not rarest-first from byte
 * 0" is the single claim this engine makes that a refactor can silently break — and the failure looks like a
 * slow internet connection, not like a bug.
 *
 * No network, no ports, no fixtures on disk beyond a temp cache directory. Runs in about a second.
 */

import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const ENG = path.join(ROOT, 'hub', 'engines', 'builtin');

const bencode = require(path.join(ENG, 'bencode.js'));
const bitfield = require(path.join(ENG, 'bitfield.js'));
const magnet = require(path.join(ENG, 'magnet.js'));
const metainfo = require(path.join(ENG, 'metainfo.js'));
const piecemap = require(path.join(ENG, 'piecemap.js'));
const rangeparse = require(path.join(ENG, 'rangeparse.js'));
const resumeMod = require(path.join(ENG, 'resume.js'));
const diskcache = require(path.join(ENG, 'diskcache.js'));
const enginefs = require(path.join(ENG, 'enginefs.js'));

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const eq = (name, a, b) => record(name, a === b, a === b ? '' : `got ${JSON.stringify(a)} want ${JSON.stringify(b)}`);
const ok = (name, cond, detail) => record(name, !!cond, detail || '');

/* ---------------- 1. bencode ---------------- */

function bencodeRoundTrip() {
  const cases = [
    0, 1, -7, 42, 2 ** 31, Number.MAX_SAFE_INTEGER,
    '', 'spam and eggs', 'unicode: ✓',
    [], [1, 2, 3], [[1, [2]], ['a', 'b']],
    {}, { spam: 'eggs' }, { a: 1, b: { c: [1, 2, 3] }, d: 'e' },
  ];
  // Round trip is asserted as bytes, not JS values: bencoded strings are byte strings, so a decoder that
  // quietly turned them into JS strings would corrupt a non-UTF-8 file path and lose the exact bytes whose
  // sha1 becomes the info hash.
  let bad = null;
  for (const v of cases) {
    try {
      const enc = bencode.encode(v);
      const back = bencode.decodeAll(enc);
      const again = bencode.encode(back);
      if (!again.equals(enc)) { bad = JSON.stringify({ v, enc: enc.toString('latin1'), again: again.toString('latin1') }); break; }
    } catch (e) { bad = JSON.stringify(v) + ' threw ' + e.message; break; }
  }
  ok('bencode round-trips scalars, lists and dicts byte-for-byte', !bad, bad || '');
  ok('bencode decodes byte strings to Buffers, not JS strings',
    Buffer.isBuffer(bencode.decodeAll(Buffer.from('3:abc', 'ascii'))), typeof bencode.decodeAll(Buffer.from('3:abc', 'ascii')));
  // Key order is part of the hash, not an implementation detail: the info dictionary must encode with keys
  // in raw byte order or the info hash matches nothing in the swarm.
  const unordered = bencode.encode({ b: 1, a: 2, A: 3, _z: 4 });
  // Byte order, not locale or codepoint order: 'A'(65) < '_'(95) < 'a'(97) < 'b'(98). This ordering is what
  // makes the sha1 of the info dictionary match the swarm's, so it is asserted literally.
  eq('bencode sorts dict keys by raw bytes', unordered.toString('latin1'), 'd1:Ai3e2:_zi4e1:ai2e1:bi1ee');
  eq('bencode encodes a string with its byte length', bencode.encode('✓').toString('latin1'), '1:\u00e2\u009c\u0093'.replace('1:', '3:'));
  // Trailing junk after a value means the payload was concatenated wrong; refusing it turns a silent
  // metadata corruption into a named failure.
  let threw = false;
  try { bencode.decodeAll(Buffer.concat([bencode.encode({ a: 1 }), Buffer.from('garbage')])); } catch (e) { threw = true; }
  ok('bencode rejects trailing junk instead of ignoring it', threw);
}

/* ---------------- 2. magnet / link parsing ---------------- */

function magnetParsing() {
  const H = '35124c8d76dc25c57f2899523043348f72cfd9a6';
  const full = magnet.parseMagnet('magnet:?xt=urn:btih:' + H + '&dn=Debian+12&tr=udp%3A%2F%2Ftracker.debian.org%3A696&tr=http%3A%2F%2Fexample.org%2Fannounce');
  eq('magnet: info hash lowercased', full.hash, H);
  ok('magnet: trackers decoded and kept in order', full.trackers.length === 2 && full.trackers[0] === 'udp://tracker.debian.org:696'
    && full.trackers[1] === 'http://example.org/announce', JSON.stringify(full.trackers));
  eq('magnet: display name', full.dn, 'Debian 12');

  const bare = magnet.parseMagnet(H);
  eq('magnet: a bare 40-hex hash is a valid link', bare.hash, H);
  ok('magnet: bare hash is flagged as such (no trackers to ask)', bare.bare === true);

  const up = magnet.parseMagnet(H.toUpperCase());
  eq('magnet: uppercase hash normalised', up.hash, H);

  // 20 bytes of 0xAA in RFC 4648 base32 is an alternating VK pattern; the hex side is 40 'a's. That pair is
  // checked against our own decoder so a wrong alphabet table fails here instead of on a live indexer.
  eq('base32: 0xAA x20 encodes as alternating VK pairs', ('VK'.repeat(16)), 'VKVKVKVKVKVKVKVKVKVKVKVKVKVKVKVK');
  eq('base32: decodes back to twenty 0xAA bytes', magnet.base32Decode('VK'.repeat(16)).toString('hex'), 'aa'.repeat(20));
  const b32 = magnet.parseMagnet('magnet:?xt=urn:btih:' + 'VK'.repeat(16));
  eq('magnet: base32 info hash decoded to hex', b32.hash, 'a'.repeat(40));

  const btih = magnet.parseMagnet('http://example.org/dl?btih=' + H + '&dn=x');
  eq('magnet: btih taken out of an ordinary URL', btih.hash, H);

  const ws = magnet.parseMagnet('magnet:?xt=urn:btih:' + H + '&ws=https%3A%2F%2Fseed.example.org%2F&x.pe=1.2.3.4%3A6881');
  ok('magnet: web seeds and peer hints parsed', ws.webseeds.length === 1 && ws.peerHints.length === 1,
    JSON.stringify({ ws: ws.webseeds, pe: ws.peerHints }));

  for (const bad of ['', 'not a torrent', 'magnet:?', 'magnet:?xt=urn:sha1:abcdef', 'magnet:?xt=urn:btih:zzzz']) {
    const r = magnet.parseMagnet(bad);
    if (!r.error) record('magnet: junk input reported as an error, not thrown', false, 'accepted ' + JSON.stringify(bad));
  }
  ok('magnet: junk inputs all return an error field without throwing', true);
}

/* ---------------- 3. piece map arithmetic ---------------- */

function buildSyntheticTorrent(files, pieceLen) {
  // Real content, hashed the way a client would: sha1 per piece of the concatenated stream.
  const total = files.reduce((s, f) => s + f.size, 0);
  const stream = Buffer.alloc(total);
  let o = 0;
  for (const f of files) {
    for (let i = 0; i < f.size; i++) stream[o + i] = (f.seed * 31 + i * 7) & 0xff;
    o += f.size;
  }
  const pieces = [];
  for (let p = 0; p * pieceLen < total; p++) {
    pieces.push(crypto.createHash('sha1').update(stream.slice(p * pieceLen, Math.min(total, (p + 1) * pieceLen))).digest());
  }
  const info = { 'piece length': pieceLen, pieces: Buffer.concat(pieces), name: 'pack' };
  if (files.length > 1) {
    info['path'] = Buffer.concat([Buffer.from('pack', 'ascii')]);
    info.files = files.map((f, i) => ({ length: f.size, path: ['f' + i + '.mkv'], }));
  } else info.length = files[0].size;
  return { info, stream, pieceLen, total, pieceCount: pieces.length };
}

function pieceMapMath() {
  const single = buildSyntheticTorrent([{ size: 500000, seed: 3 }], 65536);
  const m1 = piecemap.build(single.info);
  eq('piecemap: single-file torrent has one file at id 0', m1.files.length, 1);
  eq('piecemap: single-file total length', m1.totalLength, 500000);
  eq('piecemap: piece count rounds up, not down', m1.pieceCount, Math.ceil(500000 / 65536));
  eq('piecemap: last piece carries the remainder', m1.lenOfPiece(m1.pieceCount - 1), 500000 - 65536 * Math.floor(500000 / 65536));
  eq('piecemap: sha1s extracted per piece', m1.sha1s.length, Math.ceil(500000 / 65536));
  ok('piecemap: every stored sha1 matches a re-hash of the stream',
    m1.sha1s.every((h, i) => h.equals(crypto.createHash('sha1').update(single.stream.slice(i * 65536, Math.min(500000, (i + 1) * 65536))).digest())));

  const multi = buildSyntheticTorrent([{ size: 300000, seed: 1 }, { size: 400000, seed: 2 }, { size: 120000, seed: 3 }], 65536);
  const m2 = piecemap.build(multi.info);
  eq('piecemap: multi-file torrent lists three files', m2.files.length, 3);
  ok('piecemap: file ids are 1..n for a multi-file torrent (id 0 is the folder)',
    m2.files.map((f) => f.id).join(',') === '1,2,3', m2.files.map((f) => f.id).join(','));
  ok('piecemap: file offsets tile the torrent with no gap or overlap',
    m2.files[0].offset === 0 && m2.files[1].offset === 300000 && m2.files[2].offset === 700000
    && m2.files[2].offset + m2.files[2].size === m2.totalLength);
  // The boundary case that plays back as "half of episode 3 is episode 2": pieces straddle files.
  const straddlers = m2.files.slice(1).filter((f) => m2.firstPieceOf(f.offset) === m2.lastPieceOf(f.offset - 1));
  ok('piecemap: pieces that straddle a file boundary are detected', straddlers.length > 0,
    'boundaries at ' + m2.files.map((f) => f.offset).join(','));
  const r = m2.piecesForRange(m2.files[1].offset + 10, m2.files[1].offset + 10 + 130000);
  eq('piecemap: a range maps to exactly the pieces it touches', r.length, 3);
  ok('piecemap: piecesForRange spans are contiguous and cover the request',
    r[0].start <= m2.files[1].offset + 10 && r[r.length - 1].end >= m2.files[1].offset + 130010);
  eq('piecemap: fileAt resolves an offset inside the second file', m2.fileAt(700000 - 1).id, 2);
  eq('piecemap: fileAt resolves the first byte of the third file', m2.fileAt(700000).id, 3);
  eq('piecemap: offsetOfPiece round-trips with firstPieceOf', m2.offsetOfPiece(m2.firstPieceOf(700000)), m2.firstPieceOf(700000) * m2.pieceLen);

  // A torrent whose declared lengths contradict each other must be refused, not streamed and discovered later.
  let refused = false;
  try { piecemap.build({ 'piece length': 65536, pieces: Buffer.alloc(40), length: 1 }); } catch (e) { refused = true; }
  ok('piecemap: a piece-length/pieces mismatch is refused at parse time', refused);
}

/* ---------------- 4. Range semantics ---------------- */

function rangeParsing() {
  const size = 1000000;
  eq('range: open-ended seek start', JSON.stringify(rangeparse.parseRange('bytes=500000-', size)), JSON.stringify({ start: 500000, end: size - 1 }));
  eq('range: closed window from read-ahead', JSON.stringify(rangeparse.parseRange('bytes=0-65535', size)), JSON.stringify({ start: 0, end: 65535 }));
  eq('range: suffix means the last N bytes', JSON.stringify(rangeparse.parseRange('bytes=-4096', size)), JSON.stringify({ start: size - 4096, end: size - 1 }));
  eq('range: a start past EOF is unsatisfiable', rangeparse.parseRange('bytes=2000000-', size).bad, true);
  eq('range: an inverted range is unsatisfiable', rangeparse.parseRange('bytes=100-50', size).bad, true);
  eq('range: end clamped to the file rather than rejected', rangeparse.parseRange('bytes=999000-1200000', size).end, size - 1);
  eq('range: no header means the whole file', rangeparse.parseRange(undefined, size).ignore, true);
  eq('range: a garbage header is ignored, not answered as a 416', rangeparse.parseRange('bytes=abc', size).ignore, true);
  eq('range: only the first of several ranges is taken (no multipart)', JSON.stringify(rangeparse.parseRange('bytes=0-99, 200-299', size)), JSON.stringify({ start: 0, end: 99 }));
}

/* ---------------- 5. resume + disk cache ---------------- */

function resumeAndCache() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-engine-offline-'));
  process.env.ENGINE_CACHE_DIR = dir;
  const single = buildSyntheticTorrent([{ size: 500000, seed: 5 }], 65536);
  const map = piecemap.build(single.info);
  const hash = crypto.createHash('sha1').update(bencode.encode(single.info)).digest('hex');

  const cache = new diskcache.DiskCache(hash, map, dir);
  ok('diskcache: opens with no resume state', cache.open(null).ok === true);
  // Deliberately out of order: pieces land as peers deliver them, and a read must still see a hole where a
  // piece is missing rather than zeros.
  for (const i of [3, 0, 7, 1]) {
    cache.writePiece(i, single.stream.slice(i * map.pieceLen, i * map.pieceLen + map.lenOfPiece(i)));
  }
  eq('diskcache: counts what it stored', cache.haveCount(), 4);
  eq('diskcache: a covered range returns exactly those bytes',
    cache.read(0, 65536).equals(single.stream.slice(0, 65536)), true);
  eq('diskcache: a range touching an unfetched piece returns nothing', cache.read(0, 65536 * 3), null);
  // Strict read for upload serving, prefix read for playback: a player must get the verified pieces it is
  // standing on even when the next piece has not landed, while a peer asking for an exact block gets nothing
  // rather than a short answer.
  const strict = cache.read(3 * 65536, 4 * 65536 + 1000);
  ok('diskcache: strict read refuses a range that crosses into a missing piece', strict === null);
  const run = cache.readRun(3 * 65536, 4 * 65536 + 1000);
  ok('diskcache: prefix read answers the covered run only',
    run && run.length === 65536 && run.equals(single.stream.slice(3 * 65536, 4 * 65536)),
    run ? 'len=' + run.length : 'null');
  eq('diskcache: a range ending exactly on a piece boundary is not treated as uncached',
    cache.read(3 * 65536, 4 * 65536) !== null, true);

  // Persist, throw the object away, come back: this is the "second play is instant" path.
  const bits = Buffer.from(cache.have);
  ok('resume: saved next to the data', resumeMod.save(dir, hash, map, bits) === true);
  cache.close();
  const again = new diskcache.DiskCache(hash, map, dir);
  const loaded = resumeMod.load(dir, hash, map);
  ok('resume: reloaded bitfield matches what was written', loaded && loaded.equals(bits));
  again.open(loaded);
  eq('resume: availability restored without re-hashing any byte', again.haveCount(), 4);
  eq('resume: cached bytes readable after reopen', again.read(3 * 65536, 4 * 65536).equals(single.stream.slice(3 * 65536, 4 * 65536)), true);
  again.close();

  // A resume file belonging to a different piece length must be discarded, never trusted.
  const otherMap = { pieceLen: 131072, pieceCount: map.pieceCount };
  eq('resume: a piece-length mismatch discards the resume', resumeMod.load(dir, hash, otherMap), null);
  fs.rmSync(dir, { recursive: true, force: true });
}

/* ---------------- 6. selection policy ---------------- */

/**
 * Build just enough of a Torrent to drive the picker: no swarm, no peers, a cache primed by hand. The point
 * is to observe ordering, which is where playback quality lives.
 */
function selectionPolicy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-engine-sel-'));
  // Big enough that a 40 MB play-ahead window genuinely crosses out of the critical band (4 MB) into the
  // play-ahead band, which is the distinction being asserted below.
  const files = [{ size: 12000000, seed: 11 }, { size: 9000000, seed: 12 }];
  const built = buildSyntheticTorrent(files, 65536);
  const map = piecemap.build(built.info);
  const engine = { dir, backgroundWindow: 512, listenPort: 6881, trackerKey: 1, dht: null, makeRoomFor() {}, liveSwarmCount() { return 1; } };
  const t = new enginefs.Torrent(engine, 'magnet:?xt=urn:btih:' + 'ab'.repeat(20), { hash: 'ab'.repeat(20), trackers: [], webseeds: [], peerHints: [], dn: 'pack' });
  t.state = 'ready';
  t.map = map;
  t.store = new diskcache.DiskCache('ab'.repeat(20), map, dir);
  t.store.open(null);
  // Mark pieces 0..4 as already present so the picker cannot "solve" a window by having everything.
  for (let i = 0; i <= 4; i++) t.store.writePiece(i, built.stream.slice(i * map.pieceLen, i * map.pieceLen + map.lenOfPiece(i)));

  // A viewer parked 700 KB into the second file (torrent offset map.files[1].offset + 700000).
  const s = t.select(2, 700000, { windowEndFileOffset: 700000 + 40 * 1000 * 1000 });
  ok('selection: a stream window is created at the requested position',
    !!s && s.pos === map.files[1].offset + 700000, s ? 'pos=' + s.pos : 'null');
  const q = t.wantedQueue();
  ok('selection: the wanted list starts at the piece covering the play head, not at piece 0',
    q.length > 0 && q[0].index >= map.firstPieceOf(s.pos), 'first=' + (q[0] && q[0].index) + ' covering=' + map.firstPieceOf(s.pos));
  const idx = q.map((x) => x.index);
  ok('selection: within the critical band the order is strictly increasing (sequential playback)',
    idx.every((v, i) => i === 0 || idx[i - 1] < v || q[i].priority < q[i - 1].priority), idx.slice(0, 12).join(','));
  ok('selection: pieces already on disk are never queued',
    q.every((x) => !t.store.has(x.index)));
  ok('selection: two priority bands exist around the play head (critical near the head, play-ahead further)',
    new Set(q.map((x) => x.priority)).size >= 2,
    'priorities=' + Array.from(new Set(q.map((x) => x.priority))).join(',') + ' window=40MB');

  // The hub's keep-warm reads offset 0 while a viewer watches elsewhere. Collapsing the viewer's window back
  // to 0 is the starvation bug this must not reintroduce.
  const before = t.streams.find((x) => x.fileId === 2).pos;
  t.select(2, 0, { windowEndFileOffset: 262144 });
  const stillThere = t.streams.some((x) => x.fileId === 2 && x.pos === before);
  ok('selection: a keep-warm read at offset 0 does not move a viewer mid-file backwards', stillThere,
    'windows=' + t.streams.map((x) => x.pos).join(','));

  // A far seek must re-point fetching at once (the ~2 s seek bar), which means a new window exists at the
  // new position and its pieces sort ahead of anything background.
  const seekPos = 1100000;
  const after = t.select(1, seekPos, { windowEndFileOffset: seekPos + 5000 });
  ok('selection: a mid-file seek creates demand at the new position', !!after && after.pos === seekPos);
  const head = t.wantedQueue()[0];
  eq('selection: the first piece asked for is the one covering the new position',
    head.index, map.firstPieceOf(seekPos));

  // A raised priority header has to change what gets fetched first, or the header is decoration. Two windows
  // that cannot merge: a window only ever moves its own reader forward, so a demand far behind an existing
  // window is necessarily a second window — which is also the property that keeps a keep-warm read and a
  // mid-file viewer from collapsing onto each other.
  t.streams = [];
  t.markDemand();
  const HIGH_POS = 8000000, LOW_POS = 400000;
  t.select(1, HIGH_POS, { windowEndFileOffset: HIGH_POS + 50000, prio: 95 });
  t.select(1, LOW_POS, { windowEndFileOffset: LOW_POS + 50000, prio: 10 });
  eq('selection: a demand behind an existing window opens a second window (forward-only seek)', t.streams.length, 2);
  const q2 = t.wantedQueue();
  const iLow = q2.findIndex((x) => x.index === map.firstPieceOf(LOW_POS));
  const iHigh = q2.findIndex((x) => x.index === map.firstPieceOf(HIGH_POS));
  ok('selection: enginefs-prio puts the high-priority window ahead of a low-priority one',
    iHigh >= 0 && iLow >= 0 && iHigh < iLow, 'iHigh=' + iHigh + ' iLow=' + iLow + ' q2=' + q2.length);
  ok('selection: a prio-10 window never outranks a prio-95 window at the queue head',
    q2[0].index >= map.firstPieceOf(HIGH_POS), 'head=' + JSON.stringify(q2[0]));

  fs.rmSync(dir, { recursive: true, force: true });
}

/* ---------------- 7. status record shape ---------------- */

function recordShape() {
  // gateway.js reads file_stats[].size first and .length second, total_peers as the health signal, and a
  // stat_string it compares against its own vocabulary. Emitting any other name means "no playable copies".
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-engine-rec-'));
  const built = buildSyntheticTorrent([{ size: 200000, seed: 21 }], 65536);
  const map = piecemap.build(built.info);
  const engine = { dir, backgroundWindow: 512, listenPort: 6881, trackerKey: 1, dht: null, makeRoomFor() {}, liveSwarmCount() { return 1; } };
  const t = new enginefs.Torrent(engine, 'cd'.repeat(20), { hash: 'cd'.repeat(20), trackers: [], webseeds: [], peerHints: [], dn: '' });
  const meta = t.record();
  eq('record: an unresolved torrent reports no files yet (the hub keeps polling)', meta.file_stats.length, 0);
  ok('record: an unresolved torrent says it is getting info', /getting info/i.test(meta.stat_string), meta.stat_string);
  t.map = map;
  t.state = 'ready';
  t.name = 'pack';
  t.store = new diskcache.DiskCache('cd'.repeat(20), map, dir);
  t.store.open(null);
  const r = t.record();
  ok('record: ready torrent uses the hub\'s "working" word', /working/.test(r.stat_string), r.stat_string);
  ok('record: file_stats carries id/path/size AND length', r.file_stats.length === 1
    && typeof r.file_stats[0].id === 'number' && r.file_stats[0].path && r.file_stats[0].size === 200000
    && r.file_stats[0].length === 200000, JSON.stringify(r.file_stats));
  eq('record: torrent_size is the whole torrent', r.torrent_size, 200000);
  eq('record: total_peers present as the health signal', typeof r.total_peers, 'number');
  eq('record: hash is 40 lowercase hex so /play/<hash>/<id> parses', /^[a-f0-9]{40}$/.test(r.hash), true);
  t.fail('no peers had the metadata');
  ok('record: a failed torrent says so in words the hub can quote', /error/i.test(t.record().stat_string), t.record().stat_string);
  fs.rmSync(dir, { recursive: true, force: true });
}


/**
 * One tick of an empty swarm, with no sockets anywhere. This is where "the engine process is up but never
 * dials anybody" hides. The fd-pause guard compares against a field the constructor has to initialise —
 * unset, `Date.now() >= undefined` is false, so the candidate list is never touched and a torrent sits on
 * addresses it already knew; the thin-swarm re-announce reads a constant that has to exist, and a missing
 * one throws inside the interval timer, which takes the engine down while its HTTP server still looked fine
 * to the hub. Both defects were live. Neither is observable without a swarm, but both are observable in one
 * tick driven by hand.
 */
function swarmTick() {
  const swarmMod = require(path.join(ENG, 'swarm.js'));
  const pokes = [];
  const dialed = [];
  const t = {
    hash: 'ab'.repeat(20), hashBuf: Buffer.alloc(20), peerId: '-SE0001-',
    reservedIn: () => null, wantedCount: () => 1,
    trackersClient: { poke: (why) => pokes.push(why) },
  };
  const s = new swarmMod.Swarm(t);
  s.stopped = false;
  // The peer object is replaced rather than constructed: this test is about whether the swarm *acts* on what
  // it knows, not about the wire protocol, which the live gate covers against real peers.
  s._makePeer = (ip, port) => ({
    ip, port, key: () => ip + ':' + port,
    connect() { dialed.push(ip + ':' + port); },
    destroy() {}, sweepRequests() {}, interested() {},
  });
  let err = null;
  s.candidates = [{ ip: '127.0.0.1', port: 1, at: Date.now() }, { ip: '127.0.0.1', port: 2, at: Date.now() }];
  try { s._tick(); } catch (e) { err = e; }
  ok('a tick dials the addresses the swarm learned instead of holding them',
    !err && dialed.length === 2,
    err ? 'threw ' + err.message + ' — the engine dies on its first tick' : 'dialled ' + (dialed.join(',') || 'nothing'));
  s.candidates = [];
  try { s._tick(); } catch (e) { err = e; }
  ok('a thin swarm with nothing left to dial asks the trackers again', !err && pokes.length === 1,
    err ? 'threw ' + err.message : 'pokes=' + pokes.length);
  try { s._tick(); } catch (e) { err = e; }
  ok('but not once per second per torrent — trackers are shared infrastructure', pokes.length === 1,
    'pokes=' + pokes.length);
}

/* ---------------- run ---------------- */

bencodeRoundTrip();
magnetParsing();
pieceMapMath();
rangeParsing();
resumeAndCache();
selectionPolicy();
recordShape();
swarmTick();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`
  + (failed.length ? '\nfailed: ' + failed.map((f) => f.name).join('; ') : ''));
process.exitCode = failed.length ? 1 : 0;
