#!/usr/bin/env node
'use strict';
/*
 * scripts/check-segcache.js - the packet-system gate.
 *
 * Two fake copies of one title sit behind localhost HTTP. Both carry byte-identical content: the
 * film is a pure function of the absolute offset, so a chunk won from either copy stitches into
 * the stream without a seam. Copy A is the ranked best; copy B is the steady rival.
 *
 * Scenario one: read 16 MiB at playback pacing while copy A stalls mid-stream for six seconds.
 * Assert a continuous stream equal to the film, checksummed chunks on disk, at least one
 * stall-driven switch, both copies having carried chunks, and a quality promise frozen across it.
 *
 * Scenario two: BOTH copies stall after 4 MiB. Assert the reader drains the cached prefix whole,
 * then receives a clean warming answer - never a torn chunk, never an endless hang - with the
 * degraded annotation passing through untouched.
 *
 * Scenario three: the product floor, judged both ways. One copy above the 0.5 Mbps floor serves a
 * whole, continuous picture marked degraded at its measured rate; every copy under the floor
 * refuses to a clean warming answer. The pure floorVerdict arithmetic the hub consults is asserted
 * edge-by-edge here.
 *
 * The checksum primitive, the range-parser declines, tamper-caught verification, the manifest, and
 * the polite LRU eviction are folded in from scripts/check-segcache-unit.js (that file stays
 * untouched): one gate run proves the whole path.
 *
 * Run: node scripts/check-segcache.js   (deliberately not wired into CI; runs in well under a minute)
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const segcache = require('../hub/core/segcache');

const MB = 1024 * 1024;
const FILM = 24 * MB;      // the title both copies carry
const CHUNK = 1 * MB;      // small chunks so a stall lands inside a handful of packets
const COLLECT = 16 * MB;   // how much scenario one reads before stopping

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Minimal doubles for the Node req/res surface serveHttp talks to: a few methods and the event
// emitter are all the fake it needs, and what they record is exactly what the gate asserts.
class MockRes extends EventEmitter {
  constructor() {
    super();
    this.statusCode = null;
    this.headers = null;
    this.chunks = [];
    this.writableEnded = false;
    this.destroyed = false;
    this.sawRanged206 = false;
    this.headersOut = false;
  }
  writeHead(code, hdrs) {
    // Node throws ERR_HTTP_HEADERS_SENT on any writeHead after the first (measured on v26); the
    // double must behave the same or the gate would bless a path production rejects.
    if (this.headersOut) {
      const err = new Error('ERR_HTTP_HEADERS_SENT: headers already sent');
      err.code = 'ERR_HTTP_HEADERS_SENT';
      throw err;
    }
    this.headersOut = true;
    this.statusCode = code;
    this.headers = hdrs || {};
    if (code === 206) this.sawRanged206 = true;
    return this;
  }
  write(b) { this.chunks.push(Buffer.from(b)); return true; }
  end(b) { if (b) this.chunks.push(Buffer.from(b)); this.writableEnded = true; this.emit('close'); return this; }
  flushHeaders() { /* nothing to flush on a double */ }
  destroy() { this.destroyed = true; this.emit('close'); }
}
function mockRequest(range) {
  return Object.assign(new EventEmitter(), { method: 'GET', headers: range ? { range } : {} });
}

// The film is a pure function of the absolute offset, cached in 64 KiB blocks: both copies serve
// identical bytes and regenerating expectations stays cheap.
const BLOCK = 64 * 1024;
const blocks = new Map();
function block(i) {
  let b = blocks.get(i);
  if (b) return b;
  b = Buffer.alloc(BLOCK);
  let x = (Math.imul(i, 0x9e3779b1) ^ 0x85ebca6b) >>> 0;
  for (let k = 0; k < BLOCK; k++) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    b[k] = x & 0xff;
  }
  blocks.set(i, b);
  return b;
}
function filmSlice(from, to) {
  const out = Buffer.alloc(to - from);
  let p = from;
  while (p < to) {
    const bi = Math.floor(p / BLOCK);
    const b = block(bi);
    const start = p - bi * BLOCK;
    const take = Math.min(BLOCK - start, to - p);
    b.copy(out, p - from, start, start + take);
    p += take;
  }
  return out;
}

function startEngine(states) {
  const server = http.createServer((req, res) => {
    const m = /^\/copy\/([ab])($|\?)/.exec(req.url);
    if (!m) { res.writeHead(404); res.end(); return; }
    const which = m[1];
    const st = states[which];
    const range = /^bytes=(\d*)-(\d*)$/i.exec(String(req.headers.range || ''));
    let from = 0;
    let to = FILM - 1;
    if (range) {
      if (range[1] !== '') from = Number(range[1]);
      if (range[2] !== '') to = Math.min(Number(range[2]), FILM - 1);
    }
    if (from >= FILM) { res.writeHead(416, { 'content-range': 'bytes */' + FILM }); res.end(); return; }
    res.writeHead(206, {
      'content-type': 'video/mp4',
      'content-range': 'bytes ' + from + '-' + to + '/' + FILM,
      'accept-ranges': 'bytes',
    });
    streamCopy(res, which, from, to, st);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// Copy pacing: bytes flow at a steady rate until the copy reaches its gate offset, where it holds
// the connection open with zero bytes for holdMs - a true stall, not a refusal - then flows on.
// The hold is armed once per copy, so every request that touches the gate waits for the same moment.
function streamCopy(res, which, from, to, st) {
  // A copy may pin its own pacing: scenario three needs kilobytes-per-second honesty, and the
  // default pair (fast rival and fast best) cannot express a title sinking under the floor.
  const STEP = st.step != null ? st.step : (which === 'a' ? 128 * 1024 : 256 * 1024);
  const PERIOD = st.period != null ? st.period : (which === 'a' ? 4 : 40);
  let pos = from;
  function tick() {
    if (res.writableEnded || res.destroyed) return;
    if (st.gateAt != null && pos >= st.gateAt && st.holdUntil == null) {
      st.holdUntil = Date.now() + st.holdMs;
    }
    if (st.gateAt != null && pos >= st.gateAt && Date.now() < st.holdUntil) {
      st.timer = setTimeout(tick, 50);
      if (st.timer.unref) st.timer.unref();
      return;
    }
    const end = Math.min(pos + STEP, to + 1);
    res.write(filmSlice(pos, end));
    pos = end;
    if (pos > to) { res.end(); return; }
    st.timer = setTimeout(tick, PERIOD);
    if (st.timer.unref) st.timer.unref();
  }
  tick();
}

async function scenarioOne() {
  const states = {
    a: { gateAt: 8 * MB, holdMs: 6000, holdUntil: null, timer: null },
    b: { gateAt: null, holdMs: 0, holdUntil: null, timer: null },
  };
  const server = await startEngine(states);
  const base = 'http://127.0.0.1:' + server.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'segcache-gate1-'));
  const lines = [];
  const inst = segcache.createSegCache({
    dir,
    chunkMb: 1,
    prefetchSec: 90,
    warmGraceMs: 20000,
    log: (tag, ...rest) => lines.push([tag, ...rest].join(' ')),
  });
  const token = 'gate-one';
  const quality = { resolution: '1080p', band: 'HD', grade: 'B', gradeName: 'good enough' };
  const annotation = { degraded: false, measuredKbps: 8000 };
  const s = inst.open({
    token,
    primary: { url: base + '/copy/a', label: 'copy A (rank 1)' },
    alts: [{ url: base + '/copy/b', label: 'copy B (rank 2)' }],
    needMbps: 8,
    quality,
    annotation,
    stallWindowMs: 3000,
  });
  const promiseBefore = JSON.stringify({ quality: s.promise.quality, annotation: s.promise.annotation });
  try {
    const collected = [];
    let offset = 0;
    const readT0 = Date.now();
    while (offset < COLLECT) {
      const r = await inst.pull(token, offset, CHUNK);
      if (r.warming) throw new Error('scenario one warmed at offset ' + offset + ' - it should have switched instead');
      if (r.eof) break;
      if (!r.buf) throw new Error('pull returned nothing without eof or warming');
      assert.strictEqual(r.offset, offset, 'stream must be continuous: gap at ' + offset);
      collected.push(r.buf);
      offset += r.buf.length;
      // Playback pacing: the screen consumes roughly at bitrate, not at disk speed. The stall must
      // land while the reader is still hungry - which is exactly when the switch has to happen.
      await sleep(450);
    }
    const readMs = Date.now() - readT0;
    const joined = Buffer.concat(collected);
    assert.strictEqual(joined.length, COLLECT, 'must collect the full slice');
    assert.ok(joined.equals(filmSlice(0, COLLECT)), 'collected bytes must equal the film exactly');
    const st = inst.stats(token)[0];
    assert.ok(st.switches >= 1, 'the stall must have switched the source (switches=' + st.switches + ')');
    assert.ok(st.stalls >= 1, 'the stall must have been detected (stalls=' + st.stalls + ')');
    assert.ok(Object.keys(st.chunksWon).length >= 2,
      'both copies must have carried chunks: ' + JSON.stringify(st.chunksWon));
    assert.deepStrictEqual(
      { quality: st.quality, annotation: st.annotation },
      JSON.parse(promiseBefore),
      'the promise must be frozen across the switch'
    );
    inst.__test.flushManifest(inst.get(token));
    const man = JSON.parse(fs.readFileSync(path.join(dir, token, 'manifest.json'), 'utf8'));
    let verified = 0;
    for (const k of Object.keys(man.chunks)) {
      const buf = fs.readFileSync(path.join(dir, token, k + '.ok'));
      assert.strictEqual(segcache.sha256Hex(buf), man.chunks[k].sha, 'chunk ' + k + ' checksum');
      assert.strictEqual(buf.length, man.chunks[k].bytes, 'chunk ' + k + ' size');
      verified++;
    }
    assert.ok(verified >= 8, 'expected at least eight whole chunks, saw ' + verified);
    assert.strictEqual(st.servedBytes, COLLECT, 'served bytes must match what the reader took');
    return 'scenario one: read ' + (COLLECT / MB).toFixed(0) + ' MiB in ' + (readMs / 1000).toFixed(1)
      + 's; chunksWon=' + JSON.stringify(st.chunksWon) + '; switches=' + st.switches
      + '; stalls=' + st.stalls + '; verified=' + verified + ' chunks; promise frozen across switch';
  } finally {
    inst.shutdown();
    server.close();
    if (server.closeAllConnections) server.closeAllConnections();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function scenarioTwo() {
  const states = {
    a: { gateAt: 4 * MB, holdMs: 30000, holdUntil: null, timer: null },
    b: { gateAt: 4 * MB, holdMs: 30000, holdUntil: null, timer: null },
  };
  const server = await startEngine(states);
  const base = 'http://127.0.0.1:' + server.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'segcache-gate2-'));
  const lines = [];
  const inst = segcache.createSegCache({
    dir,
    chunkMb: 1,
    prefetchSec: 60,
    warmGraceMs: 3000,
    log: (tag, ...rest) => lines.push([tag, ...rest].join(' ')),
  });
  const token = 'gate-two';
  inst.open({
    token,
    primary: { url: base + '/copy/a', label: 'copy A (rank 1)' },
    alts: [{ url: base + '/copy/b', label: 'copy B (rank 2)' }],
    needMbps: 8,
    quality: { resolution: '720p', band: 'SD', grade: 'C', gradeName: 'watchable' },
    annotation: { degraded: true, measuredKbps: 400 },
  });
  try {
    const collected = [];
    let offset = 0;
    let warming = null;
    const t0 = Date.now();
    for (;;) {
      const r = await inst.pull(token, offset, CHUNK);
      if (r.warming) { warming = r; break; }
      if (r.eof) break;
      if (!r.buf) throw new Error('pull returned nothing without eof or warming');
      assert.strictEqual(r.offset, offset, 'stream must be continuous: gap at ' + offset);
      collected.push(r.buf);
      offset += r.buf.length;
      if (Date.now() - t0 > 25000) throw new Error('scenario two never answered within 25s');
    }
    assert.ok(warming, 'both copies stalled: the reader must get a clean warming answer');
    assert.ok(offset >= CHUNK, 'the reader must drain the cached prefix first (drained ' + offset + ' bytes)');
    const joined = Buffer.concat(collected);
    assert.ok(joined.equals(filmSlice(0, joined.length)), 'drained prefix must equal the film exactly - no torn chunk');
    const st = inst.stats(token)[0];
    assert.ok(st.warmErrors >= 1, 'the warming answer must be counted');
    assert.strictEqual(st.annotation.degraded, true, 'the degraded annotation must pass through');
    assert.strictEqual(st.annotation.measuredKbps, 400, 'the measured annotation must pass through');
    inst.__test.flushManifest(inst.get(token));
    const man = JSON.parse(fs.readFileSync(path.join(dir, token, 'manifest.json'), 'utf8'));
    let verified = 0;
    for (const k of Object.keys(man.chunks)) {
      const buf = fs.readFileSync(path.join(dir, token, k + '.ok'));
      assert.strictEqual(segcache.sha256Hex(buf), man.chunks[k].sha, 'chunk ' + k + ' checksum');
      verified++;
    }
    assert.ok(verified >= 1, 'drained chunks must be whole');
    return 'scenario two: drained ' + (offset / MB).toFixed(1) + ' MiB then warming after '
      + warming.waitedMs + 'ms; warmErrors=' + st.warmErrors + '; verified=' + verified
      + ' chunks; annotation degraded=true kbps=' + st.annotation.measuredKbps;
  } finally {
    inst.shutdown();
    server.close();
    if (server.closeAllConnections) server.closeAllConnections();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// --- the checksum path and the disk cap, folded in ----------------------------------------------
//
// The same asserts live in scripts/check-segcache-unit.js, which stays untouched; folding them here
// means one gate run proves the checksum primitive, the range parser's declines, tamper-caught
// verification, the manifest, and the polite LRU eviction together. The cache forgets politely,
// never the current film - and a tampered byte inside a finished chunk is caught, not served.
function unitChecks() {
  assert.strictEqual(segcache.sha256Hex(Buffer.from('abc')),
    crypto.createHash('sha256').update('abc').digest('hex'), 'sha256Hex must agree with crypto');
  assert.ok(/^[0-9a-f]{64}$/.test(segcache.sha256Hex(Buffer.alloc(0))), 'empty-input digest shape');
  assert.deepStrictEqual(segcache.parseRangeHeader('bytes=0-'), { begin: 0, end: null, ranged: true });
  assert.deepStrictEqual(segcache.parseRangeHeader('bytes=5-10'), { begin: 5, end: 10, ranged: true });
  assert.deepStrictEqual(segcache.parseRangeHeader('bytes=-500'), { suffix: 500, ranged: true });
  assert.deepStrictEqual(segcache.parseRangeHeader('bytes=0-100,200-300'), { multiple: true });
  assert.strictEqual(segcache.parseRangeHeader(''), null);
  assert.strictEqual(segcache.parseRangeHeader('words=0-'), null);
  assert.strictEqual(segcache.parseRangeHeader('bytes=-'), null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'segcache-gate-u-'));
  const inst = segcache.createSegCache({ dir, chunkMb: 1, maxMb: 0.003, log: () => {} });
  try {
    // A distinct URL per session: the recall pool keys content by source, and three sessions
    // sharing one URL would seed each other's chunks instead of owning their own.
    const mk = (token) => inst.open({
      token, primary: { url: 'http://127.0.0.1:1/unreachable/' + token, label: token }, alts: [],
    });
    const a = mk('unit-a');
    const b = mk('unit-b');
    inst.__test.writeChunk(b, 0, Buffer.alloc(512, 9), b.candidates[0].key);
    inst.__test.writeChunk(a, 0, Buffer.alloc(1024, 1), a.candidates[0].key);
    inst.__test.writeChunk(a, 1, Buffer.alloc(1024, 2), a.candidates[0].key);
    assert.ok(inst.__test.verifyChunk(a, 0) && inst.__test.verifyChunk(a, 1), 'written chunks must verify');
    const p0 = path.join(dir, 'unit-a', '0.ok');
    const raw = fs.readFileSync(p0);
    raw[0] ^= 0xff;
    fs.writeFileSync(p0, raw);
    assert.strictEqual(inst.__test.verifyChunk(a, 0), false, 'a tampered chunk must fail its checksum');
    fs.writeFileSync(p0, Buffer.alloc(1024, 1));
    assert.ok(inst.__test.verifyChunk(a, 0), 'a restored chunk must verify again');
    inst.__test.flushManifest(a);
    const man = JSON.parse(fs.readFileSync(path.join(dir, 'unit-a', 'manifest.json'), 'utf8'));
    assert.strictEqual(man.chunks['0'].sha, segcache.sha256Hex(Buffer.alloc(1024, 1)), 'manifest checksum 0');
    assert.strictEqual(man.chunks['1'].sha, segcache.sha256Hex(Buffer.alloc(1024, 2)), 'manifest checksum 1');
    const c = mk('unit-c');
    inst.__test.writeChunk(c, 0, Buffer.alloc(1024, 3), c.candidates[0].key);
    inst.__test.writeChunk(c, 1, Buffer.alloc(1024, 3), c.candidates[0].key);
    a.lastUsed = Date.now() - 10000;
    b.lastUsed = Date.now() - 5000;
    // The evict guard keeps a just-opened session off the chopping block; this fold is about the
    // ORDERING among sessions old enough to be eligible, so lift the guard on the two that must
    // fall. Session c keeps its guard and therefore survives on both counts.
    a.protectedUntil = 0;
    b.protectedUntil = 0;
    inst.__test.evictNow();
    assert.ok(!fs.existsSync(path.join(dir, 'unit-a')), 'the least recently used session must be evicted first');
    assert.ok(fs.existsSync(path.join(dir, 'unit-b')), 'an older-but-newer session survives');
    assert.ok(fs.existsSync(path.join(dir, 'unit-c')), 'the newest session survives');
  } finally {
    inst.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return 'unit fold: sha256Hex agrees with crypto, range parser declines exactly what it must,'
    + ' tampered chunks fail verification, manifest carries the checksums, LRU evicts politely';
}

// Scenario three: the product floor, judged both ways through the pure arithmetic and the real
// serving surface. Copy A clears the 0.5 Mbps floor while both copies stay under the 8 Mbps need:
// the honest answer is to play A, marked degraded at its measured rate, and every byte must still
// stitch whole across chunk seams. When both copies sink under the floor, the only honest promise
// is a later one: a clean warming answer with no torn chunk behind it.
async function scenarioThree() {
  const STEP_A = 30 * 1024; // 30 KiB per 400 ms is ~0.61 Mbps: above the floor, far under the need
  const STEP_B = 15 * 1024; // 15 KiB per 400 ms is ~0.31 Mbps: under the floor
  const PERIOD = 400;
  const rateA = (STEP_A * 8) / (PERIOD * 1e3);
  const rateB = (STEP_B * 8) / (PERIOD * 1e3);
  assert.deepStrictEqual(segcache.floorVerdict([rateA, rateB], { floorMbps: 0.5 }),
    { serve: true, degraded: true, measuredKbps: Math.round(rateA * 1000) },
    'one copy above the floor must be served, degraded, at its measured rate');
  assert.deepStrictEqual(segcache.floorVerdict([rateB, rateB / 2], { floorMbps: 0.5 }),
    { serve: false, degraded: false, measuredKbps: null },
    'every copy under the floor must be refused');
  assert.strictEqual(segcache.floorVerdict([], { floorMbps: 0.5 }).serve, false, 'no rates at all: nothing to serve');
  assert.strictEqual(segcache.floorVerdict([0.49], { floorMbps: 0.5 }).serve, false, '0.49 Mbps misses a 0.5 floor by a hair');
  assert.strictEqual(segcache.floorVerdict([NaN, 0, -1], { floorMbps: 0.5 }).serve, false, 'junk rates never serve');
  assert.strictEqual(segcache.floorVerdict([0.31], { floorMbps: 0.2 }).measuredKbps, 310, 'the floor is configurable');
  assert.strictEqual(segcache.floorVerdict([0.6]).measuredKbps, 600, 'the default floor is 0.5 Mbps');

  const slowStates = () => ({
    a: { step: STEP_A, period: PERIOD, gateAt: null, holdMs: 0, holdUntil: null, timer: null },
    b: { step: STEP_B, period: PERIOD, gateAt: null, holdMs: 0, holdUntil: null, timer: null },
  });

  // Branch one: a copy above the floor serves a degraded-but-whole picture.
  const server = await startEngine(slowStates());
  const base = 'http://127.0.0.1:' + server.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'segcache-gate3-'));
  const inst = segcache.createSegCache({
    dir,
    chunkMb: 0.25,
    prefetchSec: 90,
    warmGraceMs: 20000,
    // The demoter judges a stall against the product floor by default (64 KiB/s), and copy B lives
    // under it on purpose. Pinning the ceiling to 5 KiB/s keeps the demoter out of a test whose whole
    // subject is the floor policy, so the race runs long enough to prove stitching, not churn.
    stallKibPs: 5,
    log: () => {},
  });
  try {
    const token = 'gate-three';
    const quality = { resolution: '480p', band: 'SD', grade: 'C', gradeName: 'watchable' };
    const annotation = { degraded: true, measuredKbps: Math.round(rateA * 1000) };
    const s = inst.open({
      token,
      primary: { url: base + '/copy/a', label: 'copy A (rank 1)' },
      alts: [{ url: base + '/copy/b', label: 'copy B (rank 2)' }],
      needMbps: 8,
      fileSize: FILM, // the total size is what turns a served range into a definite content-range
      quality,
      annotation,
    });
    const frozen = JSON.stringify({ quality: s.promise.quality, annotation: s.promise.annotation });
    const want = 512 * 1024; // two chunks: slow copies still must stitch a seam without tearing
    const res = new MockRes();
    const t0 = Date.now();
    const served = await inst.serveHttp(mockRequest('bytes=0-' + (want - 1)), res, token, {});
    const elapsed = Date.now() - t0;
    assert.ok(served && served.handled, 'the serving surface must answer a known token');
    assert.strictEqual(res.statusCode, 206, 'a copy above the floor serves, degraded, not warming');
    assert.strictEqual(res.headers['x-hub-segcache'], '1', 'the relay must mark its own answer');
    assert.strictEqual(res.headers['x-hub-degraded'], '1', 'the degraded annotation must ride the headers');
    assert.strictEqual(res.headers['x-hub-measured-kbps'], String(annotation.measuredKbps),
      'the measured rate must ride the headers');
    assert.strictEqual(res.headers['content-range'], 'bytes 0-' + (want - 1) + '/' + FILM, 'the range must be honored');
    const joined = Buffer.concat(res.chunks);
    assert.strictEqual(joined.length, want, 'the reader must get every byte it asked for');
    assert.ok(joined.equals(filmSlice(0, want)), 'the served bytes must equal the film - no torn chunk across the seam');
    const st = inst.stats(token)[0];
    assert.strictEqual(st.servedBytes, want, 'the counters must account for every served byte');
    assert.deepStrictEqual(JSON.parse(frozen), { quality: st.quality, annotation: st.annotation },
      'the promise must stay frozen: switching carriers never re-prices the picture');
    assert.ok(elapsed < 40000, 'branch one must answer well inside the budget (took ' + elapsed + 'ms)');

    // Branch two: every copy under the floor - the only honest answer is a later one. Both copies
    // trickle then stall inside the first chunk, so nothing whole is ever served and the warming
    // body is the whole answer.
    const warmStates = {
      a: { step: STEP_B, period: PERIOD, gateAt: 64 * 1024, holdMs: 30000, holdUntil: null, timer: null },
      b: { step: 12 * 1024, period: PERIOD, gateAt: 64 * 1024, holdMs: 30000, holdUntil: null, timer: null },
    };
    const warmServer = await startEngine(warmStates);
    const warmBase = 'http://127.0.0.1:' + warmServer.address().port;
    const warmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'segcache-gate3b-'));
    const warmInst = segcache.createSegCache({
      dir: warmDir,
      chunkMb: 0.25,
      prefetchSec: 60,
      warmGraceMs: 2500,
      log: () => {},
    });
    try {
      warmInst.open({
        token: 'gate-three-warm',
        primary: { url: warmBase + '/copy/a', label: 'copy A (rank 1)' },
        alts: [{ url: warmBase + '/copy/b', label: 'copy B (rank 2)' }],
        needMbps: 8,
        quality: { resolution: '480p', band: 'SD', grade: 'C', gradeName: 'watchable' },
        annotation: { degraded: false, measuredKbps: null },
      });
      const res2 = new MockRes();
      const t2 = Date.now();
      const served2 = await warmInst.serveHttp(mockRequest('bytes=0-' + (128 * 1024 - 1)), res2, 'gate-three-warm', {});
      const warmElapsed = Date.now() - t2;
      assert.ok(served2 && served2.handled, 'the serving surface must answer even when warming');
      assert.strictEqual(res2.statusCode, 503, 'under the floor the answer is warming, not a picture');
      assert.strictEqual(res2.sawRanged206, false, 'no 206 body may open: a torn chunk must never reach the screen');
      assert.strictEqual(res2.headers['retry-after'], '5', 'the warming body must carry retry-after');
      const body = JSON.parse(Buffer.concat(res2.chunks).toString('utf8'));
      assert.strictEqual(body.warming, true, 'the warming body must say so');
      assert.strictEqual(typeof body.retryAfterMs, 'number', 'the warming body must carry retryAfterMs');
      assert.strictEqual(body.degraded, undefined, 'an undegraded promise must not invent one in the warming body');
      return 'scenario three: floor served degraded at ' + annotation.measuredKbps
        + ' kbps (' + want + ' bytes continuous across two chunks in ' + elapsed + 'ms, promise frozen);'
        + ' all-under-floor refused with a clean 503 warming body in ' + warmElapsed + 'ms'
        + ' (retry-after 5, no torn chunk)';
    } finally {
      warmInst.shutdown();
      warmServer.close();
      if (warmServer.closeAllConnections) warmServer.closeAllConnections();
      fs.rmSync(warmDir, { recursive: true, force: true });
    }
  } finally {
    inst.shutdown();
    server.close();
    if (server.closeAllConnections) server.closeAllConnections();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const t0 = Date.now();
  // Print each summary as it lands: a gate that hangs must still say which part finished.
  const unit = unitChecks();
  console.log(unit);
  const one = await scenarioOne();
  console.log(one);
  const two = await scenarioTwo();
  console.log(two);
  const three = await scenarioThree();
  console.log(three);
  if (Date.now() - t0 > 60000) throw new Error('the gate exceeded its 60s budget');
  console.log('SEG CACHE GATE OK');
}

main().catch((e) => {
  console.error('SEG CACHE GATE FAIL: ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});