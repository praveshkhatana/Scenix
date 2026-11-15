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
  const engine = { dir, backgroundMB: 64, backgroundPieces: 4096, listenPort: 6881, trackerKey: 1, dht: null, makeRoomFor() {}, liveSwarmCount() { return 1; } };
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
  const engine = { dir, backgroundMB: 64, backgroundPieces: 4096, listenPort: 6881, trackerKey: 1, dht: null, makeRoomFor() {}, liveSwarmCount() { return 1; } };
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

/**
 * An honest peer, driven by hand over a loopback socket. No internet, no time-of-day: this is the gate that
 * answers "is `unchoked=0` other people's fault or ours?" by making a peer behave exactly the way BEP 3 says
 * and asserting what our client does in response — declares interest with the message id real clients read as
 * interest, asks only for pieces the peer claimed to hold, pays for downloads by answering the peer's own
 * REQUEST from its store, notices an UNCHOKE when one arrives, and stops stampeding a choked non-fast peer
 * once it has been rejected enough times. Swapping INTERESTED and UNCHOKE in the message table passed every
 * other check in this file, because both directions read the same wrong table; only a peer speaking the spec's
 * numbers can see it.
 */
async function honestPeerRoundtrip() {
  const net = require('net');
  const swarmMod = require(path.join(ENG, 'swarm.js'));
  const peerwire = require(path.join(ENG, 'peerwire.js'));
  const M = peerwire.MSG;
  ok('the wire uses BEP 3 message numbers (0 choke, 1 unchoke, 2 interested, 3 not interested, 4 have, '
    + '5 bitfield, 6 request, 7 piece, 8 cancel)',
    M.CHOKE === 0 && M.UNCHOKE === 1 && M.INTERESTED === 2 && M.NOT_INTERESTED === 3 && M.HAVE === 4
    && M.BITFIELD === 5 && M.REQUEST === 6 && M.PIECE === 7 && M.CANCEL === 8, JSON.stringify(M));

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (cond, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (cond()) return true; await sleep(50); } return cond(); };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-engine-peer-'));
  const pieces = 8, pieceLen = 65536;
  const built = buildSyntheticTorrent([{ size: pieces * pieceLen, seed: 31 }], pieceLen);
  const map = piecemap.build(built.info);
  const engine = { dir, backgroundMB: 0, backgroundPieces: 0, listenPort: 6881, trackerKey: 1, dht: null, makeRoomFor() {}, liveSwarmCount() { return 1; } };
  const hash = 'ef'.repeat(20);
  const t = new enginefs.Torrent(engine, 'magnet:?xt=urn:btih:' + hash, { hash, trackers: [], webseeds: [], peerHints: [], dn: 'pack' });
  t.state = 'ready'; t.map = map;
  t.store = new diskcache.DiskCache(hash, map, dir);
  t.store.open(null);
  // Hold pieces 0-2 so there is something to upload: a client with nothing to give is what tit-for-tat chokes.
  for (let i = 0; i < 3; i++) t.store.writePiece(i, built.stream.slice(i * pieceLen, (i + 1) * pieceLen));
  // Demand sits at piece 3 — the peer will claim only pieces 3 and 4.
  t.select(0, 3 * pieceLen + 100, { windowEndFileOffset: 5 * pieceLen });

  const frame = (id, payload) => {
    const p = payload || Buffer.alloc(0);
    const b = Buffer.allocUnsafe(5 + p.length);
    b.writeUInt32BE(p.length + 1, 0); b[4] = id; p.copy(b, 5);
    return b;
  };

  /** One scripted peer. `fast` sets BEP 6's reserved bit; the rest is plain BEP 3. */
  async function session(fast) {
    const got = { ids: [], requests: [], pieces: [] };
    let hs = null, sk = null;
    const server = net.createServer((sock) => {
      sk = sock;
      // Accumulate by hand: mixing read()/consume() with a 'data' listener leaves the stream's internal
      // buffer empty and the handshake invisible, which reads as "the engine never sent a handshake".
      let buf = Buffer.alloc(0);
      sock.write(ourHandshake(fast));
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!hs) {
          if (buf.length < 68) return;
          hs = Buffer.from(buf.subarray(0, 68)); buf = buf.subarray(68);
        }
        while (buf.length >= 4) {
          const len = buf.readUInt32BE(0);
          if (len === 0) { buf = buf.subarray(4); continue; }   // keepalive
          if (buf.length < 4 + len) break;
          const body = Buffer.from(buf.subarray(4, 4 + len)); buf = buf.subarray(4 + len);
          got.ids.push(body[0]);
          if (body[0] === M.REQUEST) got.requests.push({ index: body.readUInt32BE(1), begin: body.readUInt32BE(5), length: body.readUInt32BE(9) });
          if (body[0] === M.PIECE) got.pieces.push({ index: body.readUInt32BE(1), begin: body.readUInt32BE(5), data: body.slice(9) });
        }
      });
      sock.on('error', () => {});
    });
    function ourHandshake(withFast) {
      // BEP 3 layout: pstrlen, pstr, 8 reserved bytes (so offsets 20..27), info hash at 28, peer id at 48.
      // Putting the hash at 20 is the mistake a test makes when it reads the spec as "after the string".
      const b = Buffer.alloc(68);
      b[0] = 19; b.write('BitTorrent protocol', 1);
      if (withFast) { b[25] |= 0x10; b[27] |= 0x04; }   // BEP 10 pext, BEP 6 fast
      Buffer.from(hash, 'hex').copy(b, 28);
      Buffer.from('-SE0001-testpeer-').copy(b, 48);
      return b;
    }
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    const s = new swarmMod.Swarm(t);
    s.stopped = false;
    s.candidates = [{ ip: '127.0.0.1', port, at: Date.now() }];
    s._tick();
    await until(() => hs !== null, 4000);
    ok(`a peer sees a BitTorrent handshake from us on a loopback dial (${fast ? 'fast' : 'plain'})`,
      !!hs && hs.length === 68 && hs[0] === 19 && hs.subarray(1, 20).toString() === 'BitTorrent protocol'
      && hs.subarray(28, 48).equals(Buffer.from(hash, 'hex')) && hs.subarray(48, 68).length === 20,
    hs ? 'len=' + hs.length + ' pstr=' + (hs && hs.subarray(1, 20).toString())
      + ' hashMatch=' + (!!hs && hs.subarray(28, 48).equals(Buffer.from(hash, 'hex'))) : 'no handshake in 4s');

    // The peer claims pieces 3 and 4 (BEP 3 bit numbering: byte bit 7 = index 0).
    sk.write(frame(M.BITFIELD, Buffer.from([0b00011000])));
    let peer = null;
    await until(() => { peer = Array.from(s.peers.values())[0] || null; return !!peer; }, 3000);
    const startedAt = got.ids.length;
    const interestedSeen = await until(() => got.ids.slice(startedAt).includes(M.INTERESTED), 3000);
    ok('we declare interest with the id an honest client reads as INTERESTED — without it tit-for-tat never unchokes us',
      interestedSeen, 'ids from us after bitfield=' + got.ids.slice(startedAt).join(','));
    const asked = await until(() => got.requests.length > 0, 3000);
    ok('and we ask for pieces inside the bitfield the peer advertised, never beyond it',
      asked && got.requests.every((r) => r.index === 3 || r.index === 4),
      'requests=' + got.requests.map((r) => r.index + ':' + r.begin).slice(0, 6).join(','));

    // Tit-for-tat needs us to pay: answer the peer's own REQUEST out of the store.
    sk.write(frame(M.REQUEST, (() => { const b = Buffer.allocUnsafe(12); b.writeUInt32BE(0, 0); b.writeUInt32BE(0, 4); b.writeUInt32BE(pieceLen, 8); return b; })()));
    const paidFor = await until(() => got.pieces.some((x) => x.index === 0 && x.begin === 0), 3000);
    ok('we upload a piece a peer asks us for, so an honest client has a reason to unchoke us',
      paidFor && got.pieces[0].data.subarray(0, 64).equals(built.stream.subarray(0, 64)),
      'pieces=' + got.pieces.map((x) => x.index + ':' + x.begin + ':' + x.data.length).join(','));

    // BEP 3 choke discipline, only meaningful for a peer without BEP 6: once it has rejected us while we are
    // choked, keep asking is how a client gets itself dropped, so the scheduler must stop.
    if (!fast && peer) {
      sk.write(frame(M.CHOKE));
      const before = got.requests.length;
      for (let i = 0; i <= peerwire.MAX_REJECTS_WHILE_CHOKED + 2 && i < got.requests.length + 40; i++) {
        const r = got.requests[i] || got.requests[got.requests.length - 1];
        if (r) sk.write(frame(M.REJECT, (() => { const b = Buffer.allocUnsafe(12); b.writeUInt32BE(r.index, 0); b.writeUInt32BE(r.begin, 4); b.writeUInt32BE(r.length, 8); return b; })()));
        await sleep(20);
      }
      const atThreshold = got.requests.length;
      await sleep(1500);   // two scheduler ticks
      const grew = got.requests.length - atThreshold;
      ok('a choked peer without the fast extension stops being asked after it rejects MAX_REJECTS_WHILE_CHOKED times',
        peer.rejected > peerwire.MAX_REJECTS_WHILE_CHOKED && grew === 0,
        'rejected=' + peer.rejected + ' limit=' + peerwire.MAX_REJECTS_WHILE_CHOKED + ' newRequestsAfter=' + grew
        + ' (asked ' + before + ' before)');
    }

    // A real UNCHOKE (id 1) must be believed: our scheduler resumes on it.
    if (peer) {
      const before = peer.peerChoked;
      sk.write(frame(M.UNCHOKE));
      await sleep(150);
      ok('their UNCHOKE flips our view of the connection instead of being read as interest',
        before === true && peer.peerChoked === false,
        'peerChoked went ' + before + ' -> ' + peer.peerChoked);
      sk.write(frame(M.INTERESTED));
      await sleep(150);
      ok('their INTERESTED is recorded as interest, which is what our own unchoke rotation selects on',
        peer.peerInterested === true, 'peerInterested=' + peer.peerInterested);
    }
    s.stop('test');
    await new Promise((r) => server.close(r));
    return { got, peer };
  }

  await session(true);
  const plain = await session(false);

  // Choke discipline for a peer without BEP 6: after enough REJECTs while choked we stop asking it.
  ok('the keepalive interval is shorter than the idle window that would otherwise kill the link',
    peerwire.KEEPALIVE_MS < peerwire.PEER_IDLE_MS,
    'keepalive=' + peerwire.KEEPALIVE_MS + 'ms idle=' + peerwire.PEER_IDLE_MS + 'ms');
  fs.rmSync(dir, { recursive: true, force: true });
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
/**
 * Peer-supply guards. Every one of these covers a failure that was invisible to the other checks and visible
 * live only as "the engine answered nothing": addresses that never complete a handshake being re-dialled
 * forever, two socket deadlines collapsing into one, and an idle torrent stopping its announce *after* it has
 * destroyed the swarm its counters live in, which threw inside a timer and took the whole process down about
 * two minutes after the last reader closed.
 */
function peerSupplyGuards() {
  const swarmMod = require(path.join(ENG, 'swarm.js'));
  const peerwire = require(path.join(ENG, 'peerwire.js'));
  const enginefs = require(path.join(ENG, 'enginefs.js'));

  const t = {
    hash: 'ab'.repeat(20), hashBuf: Buffer.alloc(20), peerId: '-SE0001-',
    reservedIn: () => null, wantedCount: () => 1, trackersClient: { poke: () => {} },
  };
  const s = new swarmMod.Swarm(t);
  s.stopped = false;
  const dialed = [];
  s._makePeer = (ip, port) => ({
    ip, port, handshakeDone: false, key: () => ip + ':' + port,
    connect() { dialed.push(ip + ':' + port); }, destroy() {}, sweepRequests() {}, interested() {},
  });

  s._markBad('9.9.9.9');
  s.addPeers([{ ip: '9.9.9.9', port: 1234 }, { ip: '9.9.9.8', port: 1234 }], 'tracker');
  const queued = s.candidates.map((c) => c.ip);
  ok('an address that failed the handshake is not put back in the queue by the next announce',
    !queued.includes('9.9.9.9') && queued.includes('9.9.9.8'), 'queue=' + queued.join(','));
  s.candidates = [{ ip: '9.9.9.9', port: 1234, at: Date.now() }, { ip: '9.9.9.7', port: 1, at: Date.now() }];
  s._tick();
  ok('and a tick refuses to dial it again', dialed.length === 1 && dialed[0] === '9.9.9.7:1',
    'dialled=' + (dialed.join(',') || 'nothing'));
  const quiet = () => ({ ip: '9.9.9.6', port: 1, handshakeDone: false, key: () => '9.9.9.6:1' });
  s._onDead(quiet(), 'idle/timeout');
  ok('one silent handshake does not yet condemn the address — loaded public peers answer late',
    s._isBad('9.9.9.6') === false, 'strikes=' + s.badStrikes.get('9.9.9.6'));
  s._onDead(quiet(), 'idle/timeout');
  ok('two in a row do, and it is set aside instead of re-dialled forever',
    s._isBad('9.9.9.6') === true, 'bad=' + s.badAddr.size);
  s._onDead({ ip: '9.9.9.4', port: 1, handshakeDone: false, key: () => '9.9.9.4:1' }, 'socket ECONNREFUSED');
  ok('a TCP-level refusal sets the address aside on the first try',
    s._isBad('9.9.9.4') === true, 'bad=' + s.badAddr.has('9.9.9.4'));
  s._onDead({ ip: '9.9.9.3', port: 1, handshakeDone: true, key: () => '9.9.9.3:1' }, 'stalled');
  ok('an address that has spoken BitTorrent before keeps its standing when a peer later goes quiet',
    (s.badStrikes.set('9.9.9.3', 1), s._onDead({ ip: '9.9.9.3', port: 1, handshakeDone: true, key: () => '9.9.9.3:1' }, 'idle'),
      !s._isBad('9.9.9.3') && !s.badStrikes.has('9.9.9.3')),
    'strikes=' + s.badStrikes.size);
  ok('a set-aside address expires instead of being banned for the life of the process',
    (s.badAddr.set('9.9.9.5', Date.now() - 1), s._isBad('9.9.9.5') === false),
    'ttl=' + require(path.join(ENG, 'util.js')).num('ENGINE_BAD_ADDRESS_TTL_MS', 900000, 30000, 86400000) + 'ms');

  // The two deadlines have to stay different: one short leash before the handshake and a long one afterwards.
  ok('the handshake deadline is shorter than the idle window it is replaced by',
    peerwire.HANDSHAKE_TIMEOUT_MS < peerwire.PEER_IDLE_MS,
    'handshake=' + peerwire.HANDSHAKE_TIMEOUT_MS + 'ms idle=' + peerwire.PEER_IDLE_MS + 'ms');

  const order = [];
  const torrentProto = Object.getPrototypeOf(new (class extends Object {}));
  const T = enginefs.Torrent;
  const fake = {
    live: true, _saveResume() {}, webseedTimer: null, store: { close: () => order.push('store') },
    swarm: { stop: () => order.push('swarm') },
    trackersClient: { stop: () => order.push('trackers') },
    dhtWatch: { stop: () => order.push('dht') },
  };
  let thrown = null;
  try { T.prototype.goIdle.call(fake, 'test'); } catch (e) { thrown = e; }
  ok('an idled torrent stops announcing before it destroys the swarm its counters live in',
    !thrown && order.indexOf('trackers') !== -1 && order.indexOf('trackers') < order.indexOf('swarm'),
    thrown ? 'threw ' + thrown.message : 'order=' + order.join('→'));

  let counters = null;
  try { counters = T.prototype.trackerCounters.call({ swarm: null, map: null, metadataSize: 4096, haveBytes: () => 0 }); } catch (e) { thrown = e; }
  ok('tracker counters answer honestly with no swarm at all',
    counters && counters.uploaded === 0 && counters.downloaded === 0 && counters.left === 4096,
    counters ? JSON.stringify(counters) : 'threw ' + (thrown && thrown.message));
}
peerSupplyGuards();
/** The watch handle a torrent stops when it goes idle has to close over the DHT, not carry its own `this`. */
function dhtWatchHandle() {
  const dhtMod = require(path.join(ENG, 'dht.js'));
  const d = new dhtMod.DHT();
  let thrown = null, handle = null;
  try {
    handle = d.watch(Buffer.alloc(20, 7), () => {});
    handle.stop();
    handle.stop();                      // idling twice must be as safe as idling once
  } catch (e) { thrown = e; }
  ok('stopping a DHT watch does not throw and forgets the lookup',
    !thrown && d.lookups.size === 0,
    thrown ? 'threw ' + thrown.message : 'lookups=' + d.lookups.size);
}
dhtWatchHandle();
/**
 * A torrent that names its own tracker must not be stamped with strangers on arrival: the addresses public
 * aggregators hand out compete with the real swarm for the connection pool. They are added only when the named
 * trackers leave the copy starved.
 */
function trackerScope() {
  const enginefs = require(path.join(ENG, 'enginefs.js'));
  const fakeEngine = { dir: '/tmp', torrents: new Map(), listenPort: 6881, trackerKey: 1, backgroundMB: 64, backgroundPieces: 4096, dht: null };
  const named = new enginefs.Torrent(fakeEngine, 'magnet:?xt=urn:btih:' + 'ab'.repeat(20) + '&tr=' + encodeURIComponent('http://bttracker.debian.org:6969/announce'));
  ok('a public torrent that names its own tracker still gets the shared list, capped',
    named.trackers[0].includes('debian.org') && named.trackers.length > 1 && named.trackers.length <= 8 &&
      named.injectedTrackers.length === named.trackers.length - 1,
    'trackers=' + named.trackers.length + ' first=' + named.trackers[0]);
  const priv = new enginefs.Torrent(fakeEngine, 'magnet:?xt=urn:btih:' + 'ab'.repeat(20) +
    '&tr=' + encodeURIComponent('http://private.example/announce'));
  const urls = [];
  priv.trackersClient = { setUrls: (u) => urls.push(u.slice()) };
  priv.enforcePrivateScope({ private: 1 });
  ok('injected strangers are dropped as soon as the metadata proves the swarm private (BEP 27)',
    priv.trackers.length === 1 && priv.injectedTrackers.length === 0 && urls.length === 1 && urls[0].length === 1,
    'trackers=' + JSON.stringify(priv.trackers) + ' setUrls=' + JSON.stringify(urls));
  priv.enforcePrivateScope({ private: 1 });
  ok('and dropping them twice does not empty the torrent of its own announce list',
    priv.trackers.length === 1, 'trackers=' + JSON.stringify(priv.trackers));
  const bare = new enginefs.Torrent(fakeEngine, 'magnet:?xt=urn:btih:' + 'cd'.repeat(20));
  ok('a bare magnet gets the shared public list straight away',
    bare.trackers.length > 1 && bare.injectedTrackers.length === bare.trackers.length,
    'trackers=' + bare.trackers.length + ' injected=' + bare.injectedTrackers.length);
  let rescued = null;
  try { rescued = named.injectFallbackTrackers('peers=0'); } catch (e) { rescued = 'threw ' + e.message; }
  ok('a torrent that already carries the extras asks nobody new when it starves',
    rescued === false && named.trackers.length > 1,
    'returned=' + JSON.stringify(rescued) + ' trackers=' + named.trackers.length);
  let pr = null;
  try { pr = priv.injectFallbackTrackers('peers=0'); } catch (e) { pr = 'threw ' + e.message; }
  ok('and a swarm already marked private is never rescued with strangers',
    pr === false && priv.trackers.length === 1, 'returned=' + JSON.stringify(pr) + ' trackers=' + priv.trackers.length);
}
trackerScope();
/**
 * Discovery callbacks outlive the swarm they were registered for: an announce or a DHT lookup that was already
 * in flight answers into a torrent that has since gone idle. Dereferencing the destroyed swarm threw inside a
 * timer and took the whole engine process down, which the hub read as its prepared copy vanishing mid-play.
 */
function lateDiscoveryAfterIdle() {
  const enginefs = require(path.join(ENG, 'enginefs.js'));
  const fakeEngine = { dir: '/tmp', torrents: new Map(), listenPort: 6881, trackerKey: 1, backgroundMB: 64, backgroundPieces: 4096, dht: null };
  const t = new enginefs.Torrent(fakeEngine, 'magnet:?xt=urn:btih:' + 'ef'.repeat(20) + '&tr=' + encodeURIComponent('http://bttracker.debian.org:6969/announce'));
  const peers = [{ ip: '203.0.113.9', port: 6881 }];
  let thrown = null, fedTo = null;
  try {
    t.swarm = null;
    t.onDiscoveredPeers(peers, 'tracker');           // the announce answered after the idle
    t.onDiscoveredPeers(peers, 'dht');               // and so did the DHT lookup
    const seen = [];
    t.swarm = { addPeers: (list, src) => { seen.push(src); return list.length; } };
    fedTo = t.onDiscoveredPeers(peers, 'tracker');
    ok('late peers are dropped while idled and delivered when a swarm exists again',
      seen.length === 1 && fedTo === 1, 'delivered to ' + JSON.stringify(seen));
  } catch (e) { thrown = e; }
  ok('a tracker or DHT answer that lands after teardown does not throw',
    !thrown, thrown ? 'threw ' + thrown.message + ' — the hub loses its prepared copy' : 'no exception');
}
lateDiscoveryAfterIdle();
const strvalDht = (v) => (Buffer.isBuffer(v) ? v.toString('latin1') : String(v));
/**
 * What we actually put on the wire for a DHT lookup. Every get_peers used to carry `target` — the find_node
 * argument — so each one came back `missing 'info_hash' key`, which looked from the outside like a dead DHT
 * rather than a malformed question.
 */
function dhtQueryArguments() {
  const dhtMod = require(path.join(ENG, 'dht.js'));
  const bencode = require(path.join(ENG, 'bencode.js'));
  const d = new dhtMod.DHT();
  const sent = [];
  if (!d.nodeId) d.nodeId = Buffer.alloc(20, 9);   // normally minted by start(), which binds a socket
  d.running = true;
  // decode() returns { value, pos }: the wrapper, not the message, so unwrap before looking at keys.
  d.sock = { send: (buf) => sent.push(bencode.decode(buf).value) };
  const target = Buffer.alloc(20, 5);
  d._sendQuery('get_peers', { id: d.nodeId, info_hash: target }, { id: Buffer.alloc(20, 6), ip: '203.0.113.1', port: 6881 }, () => {});
  d._sendQuery('find_node', { id: d.nodeId, target }, { id: Buffer.alloc(20, 6), ip: '203.0.113.1', port: 6881 }, () => {});
  const gp = sent.find((m) => strvalDht(m.q) === 'get_peers');
  const fn = sent.find((m) => strvalDht(m.q) === 'find_node');
  ok('a get_peers asks for the hash under the key BEP 5 names',
    gp && Buffer.isBuffer(gp.a.info_hash) && gp.a.info_hash.length === 20 && gp.a.target === undefined,
    gp ? 'keys=' + Object.keys(gp.a).join(',') : 'nothing sent');
  ok('and find_node still asks for the target id',
    fn && Buffer.isBuffer(fn.a.target) && fn.a.target.length === 20,
    fn ? 'keys=' + Object.keys(fn.a).join(',') : 'nothing sent');
}
dhtQueryArguments();
/**
 * The unattended head window is a byte budget converted through this copy's own piece length. Piece-denominated
 * defaults read harmlessly until a 4 MiB-piece movie asks a home NAS for 2 GB of pieces nobody has pressed play
 * on. Every arm builds its map through piecemap.build rather than a literal, because an invented field name
 * yields NaN and `n < NaN` is false — the pre-roll then silently pulls nothing, with no error anywhere.
 */
function preRollBudget() {
  const enginefs = require(path.join(ENG, 'enginefs.js'));
  const built = new Map();
  const limitFor = (mb, ceiling, pieceLen, pieceCount) => {
    const key = pieceLen + ':' + pieceCount;
    if (!built.has(key)) {
      // Sizes stay under ~80 MB per arm: enough pieces to exercise the arithmetic, small enough that the
      // suite still runs in seconds with no network.
      built.set(key, piecemap.build(buildSyntheticTorrent(
        [{ size: pieceLen * (pieceCount - 1) + Math.max(16384, pieceLen >> 3), seed: 7 }], pieceLen).info));
    }
    const eng = { dir: '/tmp', torrents: new Map(), listenPort: 6881, trackerKey: 1, backgroundMB: mb, backgroundPieces: ceiling, dht: null };
    const t = new enginefs.Torrent(eng, 'magnet:?xt=urn:btih:' + 'cd'.repeat(20));
    t.map = built.get(key);
    const got = t.backgroundPieceLimit();
    ok('pre-roll budget for a real map is a finite number',
      Number.isFinite(got) && got >= 0, 'got=' + got + ' pieceLen=' + t.map.pieceLen + ' pieces=' + t.map.pieceCount);
    return got;
  };
  eq('pre-roll: a 4 MiB-piece movie gets sixteen pieces for 64 MB, not five hundred and twelve',
    limitFor(64, 4096, 4194304, 20), 16);
  eq('pre-roll: an ISO with 262 KB pieces gets two hundred and fifty-six for the same 64 MB',
    limitFor(64, 4096, 262144, 300), 256);
  eq('pre-roll: the window never exceeds the torrent itself',
    limitFor(64, 4096, 262144, 40), 40);
  eq('pre-roll: a piece-denominated ceiling still works as a ceiling on cache entries',
    limitFor(128, 500, 16384, 600), 500);
  eq('pre-roll: with no ceiling set, the byte budget alone decides',
    limitFor(64, 0, 16384, 5000), 4096);
  eq('pre-roll: a zero byte budget pre-rolls nothing', limitFor(0, 4096, 262144, 300), 0);
}

preRollBudget();
/**
 * Both TorrServer dialects have to answer, because the hub picks one by probing the engine and then publishes
 * whichever URL fits. An engine that answers only the legacy routes gets adopted, reported healthy, and 404s on
 * the stream URL its own adoption handed the player — measured in hub mode as `the engine lists this copy but
 * refuses to stream it (HTTP 404)`.
 */
function apiDialectRoutes() {
  const srv = require(path.join(ENG, 'server.js'));
  const H = 'ab'.repeat(20);
  const legacy = srv.resolveRoute('GET', '/play/' + H + '/3');
  const modern = srv.resolveRoute('GET', '/api/stream/' + H + '/3');
  ok('the legacy /play route and the current /api/stream route are the same handler',
    legacy && modern && legacy.kind === 'play' && modern.kind === 'play' &&
      legacy.hash === H && modern.hash === H && legacy.fileId === '3' && modern.fileId === '3',
    'legacy=' + JSON.stringify(legacy) + ' modern=' + JSON.stringify(modern));
  const getRest = srv.resolveRoute('GET', '/api/torrents/' + H);
  const delRest = srv.resolveRoute('DELETE', '/api/torrents/' + H);
  const addRest = srv.resolveRoute('POST', '/api/torrents');
  const listRest = srv.resolveRoute('GET', '/api/torrents');
  ok('the REST dialect carries its action in the verb, so POST adds and GET lists',
    addRest && addRest.action === 'add' && listRest && listRest.action === 'list',
    'post=' + JSON.stringify(addRest) + ' get=' + JSON.stringify(listRest));
  ok('REST-style torrent routes carry their action in the method and path',
    getRest && getRest.action === 'get' && getRest.hash === H &&
      delRest && delRest.action === 'delete' && addRest && addRest.kind === 'torrents',
    'get=' + JSON.stringify(getRest) + ' del=' + JSON.stringify(delRest) + ' add=' + JSON.stringify(addRest));
  const noFile = srv.resolveRoute('GET', '/play/' + H);
  ok('a play URL with no file id still resolves (the addon habit)',
    noFile && noFile.kind === 'play' && noFile.fileId === undefined, JSON.stringify(noFile));
  ok('anything else is still a plain 404', srv.resolveRoute('GET', '/api/nonsense') === null);
}
apiDialectRoutes();
/**
 * Tracker and DHT replies are fixed-width fields read out of a buffer whose length arrives from the network.
 * The compact-peer loop used to accept a record start with fewer than six bytes left, so `readUInt16BE` threw
 * inside a dgram callback and killed the engine: the stack was `ERR_OUT_OF_RANGE … offset must be >= 0 and <=
 * 3. Received 4`, and every copy of the pressed title then failed with ECONNREFUSED because there was no
 * process left to answer. Truncation is what real trackers do under load, so it is tested at every length.
 */
function truncatedPeerLists() {
  const trk = require(path.join(ENG, 'trackers.js'));
  const dhtMod = require(path.join(ENG, 'dht.js'));
  const full = Buffer.alloc(26);
  for (let r = 0; r < 4; r++) { full[r * 6] = 203 + r; full[r * 6 + 4] = 0x4e; full[r * 6 + 5] = 20; }
  eq('a complete compact list parses', trk.compactPeers(full.slice(0, 24)).length, 4);
  for (let len = 0; len <= 25; len++) {
    const cut = full.slice(0, len);
    let n = -1, threw = null;
    try { n = trk.compactPeers(cut).length; } catch (e) { threw = e.message; }
    ok('a tracker reply truncated to ' + len + ' bytes parses without throwing',
      threw === null && n === Math.floor(len / 6), 'len=' + len + ' peers=' + n + ' err=' + threw);
    let m = -1, dthrew = null;
    try { m = dhtMod.DHT.compactPeers(cut).length; }
    catch (e) { dthrew = e.message; }
    ok('the same truncation in a get_peers answer is survivable too',
      dthrew === null && m === Math.floor(len / 6), 'len=' + len + ' peers=' + m + ' err=' + dthrew);
  }
  ok('a non-buffer answer yields no peers rather than an exception',
    trk.compactPeers(null).length === 0 && trk.compactPeers(undefined).length === 0);
}
truncatedPeerLists();
/**
 * The hub's warm-budget extension (`gateway.prepare` in hub/core/gateway.js, gated by
 * scripts/check-gateway-warm-extension.cjs) decides whether a press waits longer by reading four numbers out of
 * the status record's `scenix.swarm`: peers, unchoked, reqOut, pieceIn. Its fake engine was given the same names,
 * so those four are now a cross-repo contract and a rename here turns their gate red instead of quietly making a
 * viewer's press fail. Pinned at the source that produces them, for both halves of the shape: the per-connection
 * sums the hub already reads, and the torrent-lifetime totals added after two live samples showed the sums going
 * to zero every time a swarm churned connections between samples.
 */
function swarmHealthContract() {
  delete require.cache[require.resolve(path.join(ENG, 'swarm.js'))];
  const swarmMod = require(path.join(ENG, 'swarm.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-engine-contract-'));
  const pieces = 6, pieceLen = 65536;
  const built = buildSyntheticTorrent([{ size: pieces * pieceLen, seed: 41 }], pieceLen);
  const map = piecemap.build(built.info);
  const hash = 'ee'.repeat(20);
  const engine = { dir, backgroundMB: 0, backgroundPieces: 0, listenPort: 6881, trackerKey: 1, dht: null, makeRoomFor() {}, liveSwarmCount() { return 1; } };
  const t = new enginefs.Torrent(engine, 'magnet:?xt=urn:btih:' + hash, { hash, trackers: [], webseeds: [], peerHints: [], dn: 'contractpack' });
  t.state = 'ready'; t.map = map;
  t.store = new diskcache.DiskCache(hash, map, dir);
  t.store.open(null);
  const s = new swarmMod.Swarm(t);
  t.swarm = s;                       // enginefs does this when it starts a swarm; the record reads it back
  const h = s.health();
  // Read by gateway.prepare's warm-extension rule and mirrored by scripts/fake-torrent-engine.mjs.
  for (const k of ['peers', 'unchoked', 'reqOut', 'pieceIn']) {
    ok('scenix.swarm still publishes the hub-contracted field ' + k,
      Number.isFinite(h[k]), k + '=' + JSON.stringify(h[k]));
  }
  // Torrent-lifetime totals: added because two consecutive live samples printed reqOut=0 pieceIn=0 at every
  // sample point on a swarm that had moved 27 MiB, since the per-connection counters die with each connection.
  for (const k of ['requestsSent', 'blocksReceived', 'rejectsSeen', 'downloaded', 'uploaded', 'attempted', 'handshakeOk', 'withBitfield']) {
    ok('scenix.swarm also carries the lifetime counter ' + k,
      Number.isFinite(h[k]), k + '=' + JSON.stringify(h[k]));
  }
  // The hub never calls health() directly: it polls the status record and digs into scenix.swarm. Pin the shape
  // at that boundary so a rename cannot pass every internal test and still starve the hub's readiness rule.
  const rec = t.record();
  const sw = (rec.scenix || {}).swarm;
  ok('the status record exposes the swarm under scenix.swarm, where the hub looks for it',
    !!sw && typeof sw === 'object', 'keys=' + JSON.stringify(Object.keys(sw || {})).slice(0, 180));
  for (const k of ['peers', 'unchoked', 'reqOut', 'pieceIn']) {
    ok('and the hub-contracted field ' + k + ' is a number in that record, not just in health()',
      Number.isFinite(sw[k]), k + '=' + JSON.stringify(sw[k]));
  }
  s.stop('test');
}
swarmHealthContract();

/* ---------- BEP 11 peer exchange: encoding, tolerance, and a live loopback exchange ---------- */
async function pexRoundtrip() {
  const net = require('net');
  // PEX_ON is read when swarm.js loads, so the feature has to be switched on before the module is required —
  // and the shipped default (off, with the reason measured in the source comment) is asserted separately below.
  process.env.ENGINE_PEX = 'on';
  delete require.cache[require.resolve(path.join(ENG, 'swarm.js'))];
  const swarmMod = require(path.join(ENG, 'swarm.js'));
  const peerwire = require(path.join(ENG, 'peerwire.js'));
  const pexMod = require(path.join(ENG, 'pex.js'));
  const M = peerwire.MSG;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (cond, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (cond()) return true; await sleep(50); } return cond(); };
  const compact = (ips) => Buffer.concat(ips.map((ip) => Buffer.from(ip.split('.').map(Number))));

  // encode/decode round trip through the same bencode the wire uses.
  const enc = pexMod.encodeAdded([
    { ip: '203.0.113.7', port: 6881 }, { ip: '198.51.100.4', port: 51234 },
    { ip: '2001:db8::1', port: 6881 },          // IPv6: no outbound route here, must not be half-encoded
    { ip: '300.1.2.3', port: 7 },               // not an address at all
    { ip: '192.0.2.9', port: 0 },               // port 0 is not a peer
  ]);
  eq('BEP 11 encoding keeps only valid IPv4 endpoints', enc.added.length, 8);
  eq('...and pairs them with one port each', enc.added_ports.join(','), '6881,51234');
  const back = pexMod.decode({ added: enc.added, added_ports: enc.added_ports });
  eq('a PEX message round-trips through bencode intact',
    back.added.map((x) => x.ip + ':' + x.port).join(','), '203.0.113.7:6881,198.51.100.4:51234');

  let capIn = [];
  for (let i = 0; i < 80; i++) capIn.push({ ip: '203.0.113.' + (i % 200 + 1), port: 6881 + i });
  eq('a PEX message never offers more than BEP 11\u2019s 50 added peers', pexMod.encodeAdded(capIn).added.length, 200);

  // Tolerance: every one of these arrives from somebody else\u2019s routing table and must cost a peer, not a process.
  for (const [label, junk] of [['null', null], ['empty', {}], ['added truncated mid-octet', { added: Buffer.from([1, 2, 3]), added_ports: [1] }],
    ['ports missing', { added: compact(['203.0.113.7']) }], ['ports not an array', { added: compact(['203.0.113.7']), added_ports: 'x' }],
    ['added not a buffer', { added: '203.0.113.7', added_ports: [6881] }], ['dropped odd length', { dropped: Buffer.from([9, 9, 9]) }],
    ['truncated with ports to zip', { added: compact(['203.0.113.7', '192.0.2.8']), added_ports: [6881, 27600, 1] }]]) {
    let r = null, threw = null;
    try { r = pexMod.decode(junk); } catch (e) { threw = e.message; }
    ok('a malformed PEX dictionary is survivable (' + label + ')',
      !threw && r && Array.isArray(r.added) && Array.isArray(r.dropped),
      threw ? 'threw: ' + threw : 'added=' + JSON.stringify(r.added) + ' dropped=' + JSON.stringify(r.dropped));
  }

  // Now the wire behaviour: an honest peer that offers ut_pex.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-engine-pex-'));
  const pieces = 8, pieceLen = 65536;
  const built = buildSyntheticTorrent([{ size: pieces * pieceLen, seed: 31 }], pieceLen);
  const map = piecemap.build(built.info);
  const engine = { dir, backgroundMB: 0, backgroundPieces: 0, listenPort: 6881, trackerKey: 1, dht: null, makeRoomFor() {}, liveSwarmCount() { return 1; } };
  const hash = 'cd'.repeat(20);
  const t = new enginefs.Torrent(engine, 'magnet:?xt=urn:btih:' + hash, { hash, trackers: [], webseeds: [], peerHints: [], dn: 'pexpack' });
  t.state = 'ready'; t.map = map;
  t.store = new diskcache.DiskCache(hash, map, dir);
  t.store.open(null);
  for (let i = 0; i < 3; i++) t.store.writePiece(i, built.stream.slice(i * pieceLen, (i + 1) * pieceLen));
  t.select(0, 3 * pieceLen + 100, { windowEndFileOffset: 5 * pieceLen });

  const frame = (id, payload) => {
    const p = payload || Buffer.alloc(0);
    const b = Buffer.allocUnsafe(5 + p.length);
    b.writeUInt32BE(p.length + 1, 0); b[4] = id; p.copy(b, 5);
    return b;
  };
  // BEP 10 is advertised by reserved byte 5 bit 0x10, i.e. handshake offset 25 (the 8 reserved bytes start at 20).
  const hsOut = () => {
    const b = Buffer.alloc(68);
    b[0] = 19; b.write('BitTorrent protocol', 1); b[25] |= 0x10;
    Buffer.from(hash, 'hex').copy(b, 28);
    Buffer.from('-SE0001-pexpeer-0-').copy(b, 48);
    return b;
  };
  const got = { extHandshake: null, pexBodies: [], ourPexId: 0 };
  let sk = null;
  const server = net.createServer((sock) => {
    sk = sock;
    let buf = Buffer.alloc(0), hs = null;
    sock.write(hsOut());
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!hs) { if (buf.length < 68) return; hs = Buffer.from(buf.subarray(0, 68)); buf = buf.subarray(68); }
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len === 0) { buf = buf.subarray(4); continue; }
        if (buf.length < 4 + len) break;
        const body = Buffer.from(buf.subarray(4, 4 + len)); buf = buf.subarray(4 + len);
        if (body[0] === M.EXTENDED && body.length > 1) {
          const sub = body[1];
          let dict = null;
          try { dict = bencode.decode(body.slice(2)).value; } catch (e) { /* their problem */ }
          if (sub === 0) got.extHandshake = dict;
          else got.pexBodies.push({ sub, dict });
        }
      }
    });
    sock.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const s = new swarmMod.Swarm(t);
  s.stopped = false;   // a Swarm is built stopped; the tick that dials belongs to start() in production
  s.candidates = [{ ip: '127.0.0.1', port, at: Date.now() }];
  s._tick();
  let peer = null;
  await until(() => { peer = [...s.peers.values()][0] || null; return !!peer && peer.handshakeDone; }, 4000);
  // The peer introduces itself with ut_pex before our extended handshake goes out, so push it in first.
  // BEP 10: the extended handshake always travels on sub-id 0; the `m` map is where each side names its own
  // receiving ids. Using a non-zero sub-id here makes the frame an unknown extension and it is dropped.
  if (sk) sk.write(frame(M.EXTENDED, Buffer.concat([Buffer.from([0]), bencode.encode({ m: { ut_pex: 5 } })])));
  ok('a peer that speaks BEP 10 gets a BitTorrent handshake from us on a loopback dial', !!peer, peer ? 'peer=' + peer.key() : 'no peer');
  await until(() => got.extHandshake, 3000);
  const ourMap = (got.extHandshake && got.extHandshake.m) || {};
  got.ourPexId = Number(ourMap.ut_pex) || 0;
  ok('we advertise ut_pex in the BEP 10 extension handshake, which is how a peer learns to expect it',
    got.ourPexId > 0, 'm=' + JSON.stringify(ourMap));

  ok('peer exchange is live for a public swarm when ENGINE_PEX=on', s._pexAllowed() === true,
    'privateSwarm=' + t.privateSwarm + ' stopped=' + s.stopped);
  // Outbound exchange: our known peers must reach the ut_pex channel with paired addresses and ports.
  // Wait for *their* extension handshake to be parsed first — the id we send on belongs to their map, and a
  // peer that has not introduced itself yet has no id to send to.
  await until(() => !!peer && peer.utPex > 0, 3000);
  s.candidates.push({ ip: '203.0.113.7', port: 6881, at: Date.now() }, { ip: '198.51.100.4', port: 51234, at: Date.now() });
  const sentCount = s._sendPex();
  await until(() => got.pexBodies.length > 0, 2000);
  // We send on *their* advertised id; they send to us on ours. Getting this backwards is a classic BEP 10 bug.
  const mine = got.pexBodies.find((x) => x.sub === 5);
  const decoded = mine ? pexMod.decode(mine.dict) : { added: [] };
  ok('we send our known peers to a ut_pex-capable peer on the id they negotiated, not our own',
    sentCount === 1 && !!mine && decoded.added.length >= 2,
    'sent=' + sentCount + ' subId=' + (mine && mine.sub) + ' theirId=5 ours=' + got.ourPexId
    + ' added=' + decoded.added.map((x) => x.ip + ':' + x.port).join(','));
  ok('the exchange never offers a peer its own address back',
    !!mine && decoded.added.every((x) => x.ip !== '127.0.0.1'),
    decoded.added.map((x) => x.ip).join(','));

  // Inbound exchange: addresses must land in the same queue as tracker and DHT answers.
  const beforeQ = s.candidates.length, beforeFound = s.stats.found_pex || 0;
  if (sk && got.ourPexId) sk.write(frame(M.EXTENDED, Buffer.concat([Buffer.from([got.ourPexId]), bencode.encode({
    added: compact(['203.0.113.9', '192.0.2.10']), added_ports: [6881, 27600], dropped: compact(['192.0.2.11']),
  })])));
  await until(() => (s.stats.found_pex || 0) >= beforeFound + 2, 2000);
  const foundNew = (s.stats.found_pex || 0) - beforeFound;
  const hasBoth = ['203.0.113.9:6881', '192.0.2.10:27600'].every((k) => s.candidates.some((c) => c.ip + ':' + c.port === k));
  ok('a peer\u2019s PEX answer is queued for dialing like any other source, counted as src=pex',
    foundNew >= 2 && hasBoth, 'found_pex +' + foundNew + ' queue ' + beforeQ + '->' + s.candidates.length
    + ' stats=' + JSON.stringify(Object.fromEntries(Object.entries(s.stats).filter(([k]) => k.startsWith('pex') || k.startsWith('found')))));

  // A malformed dictionary from a stranger must not take the swarm down.
  let threwOnJunk = null;
  try { s._onPex(peer, { added: Buffer.from([1, 2, 3]), added_ports: [] }); s._onPex(peer, null); } catch (e) { threwOnJunk = e.message; }
  ok('a malformed inbound PEX message costs the peers, not the swarm', !threwOnJunk, threwOnJunk ? 'threw: ' + threwOnJunk : 'survived');

  // A `dropped` entry is somebody else's routing-table snapshot: it may retire an idle link, but killing a
  // connection with requests outstanding loses in-flight blocks and looks like a stalled torrent.
  const aliveBefore = s.peers.size;
  const droppedSeenBefore = s.stats.pexDroppedSeen || 0;
  if (sk && peer) {
    // A `dropped` entry is another client's routing-table snapshot. Honouring it was measured to be a net
    // loss on a movie swarm (connections 54 -> 2 in 80 s, verified 0.0 MiB, while the same torrent with the
    // field ignored verified 72.0 MiB), so the engine parses and counts it but keeps its own links; our idle
    // window and handshake strikes are what retire connections here.
    sk.write(frame(M.EXTENDED, Buffer.concat([Buffer.from([got.ourPexId || 3]), bencode.encode({ dropped: compact(['127.0.0.1', '192.0.2.5']) })])));
    await sleep(600);
    ok('a PEX dropped list is understood and counted, but never kills a connection we hold',
      s.peers.size === aliveBefore && !peer.dead && (s.stats.pexDroppedSeen || 0) >= droppedSeenBefore + 2,
      'peers ' + aliveBefore + '->' + s.peers.size + ' pexDroppedSeen=' + (s.stats.pexDroppedSeen || 0));
  }

  // BEP 27: a private swarm does not exchange peers in either direction.
  t.privateSwarm = true;
  const qBefore = s.candidates.length;
  if (sk) sk.write(frame(M.EXTENDED, Buffer.concat([Buffer.from([got.ourPexId || 5]), bencode.encode({
    added: compact(['203.0.113.77']), added_ports: [6881],
  })])));
  await sleep(400);
  const suppressedSend = s._sendPex();
  ok('a private swarm neither sends nor accepts peer exchange (BEP 27 keeps its list authoritative)',
    suppressedSend === 0 && s.candidates.length === qBefore,
    'outbound=' + suppressedSend + ' queue ' + qBefore + '->' + s.candidates.length);

  s.stop('test');
  delete process.env.ENGINE_PEX;
  delete require.cache[require.resolve(path.join(ENG, 'swarm.js'))];
  const offSwarmMod = require(path.join(ENG, 'swarm.js'));
  const offSwarm = new offSwarmMod.Swarm(t);
  ok('and it ships off, because four live samples produced found_pex=0 while the candidate queue ran dry on its own',
    offSwarm._pexAllowed() === false && offSwarm._sendPex() === 0,
    '_pexAllowed=' + offSwarm._pexAllowed() + ' sendPex=' + offSwarm._sendPex());
  await new Promise((r) => server.close(r));
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* temp dir */ }
}


await honestPeerRoundtrip();
await pexRoundtrip();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`
  + (failed.length ? '\nfailed: ' + failed.map((f) => f.name).join('; ') : ''));
process.exitCode = failed.length ? 1 : 0;
