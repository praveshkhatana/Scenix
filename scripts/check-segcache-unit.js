#!/usr/bin/env node
'use strict';
/*
 * scripts/check-segcache-unit.js - the checksum path and the disk cap, no network involved.
 *
 * Plain asserts in the repo gate style: any failure exits nonzero, success prints one line.
 * What it proves, and why each piece matters:
 *   - sha256Hex agrees with crypto, because every chunk's promise of wholeness rests on it;
 *   - range parsing declines exactly what the cushion must keep answering (multi-range, suffix
 *     against an unknown size, malformed heads);
 *   - the .part -> checksum -> .ok path verifies, and verification reads the DISK, so a tampered
 *     byte inside a finished chunk is caught instead of served;
 *   - the manifest carries the checksums a resumed session will trust;
 *   - when the disk cap is overrun, the least recently used finished session is evicted first and
 *     newer sessions survive - the cache forgets politely, never the current film.
 *
 * Run: node scripts/check-segcache-unit.js
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const segcache = require('../hub/core/segcache');

// --- checksum primitive -----------------------------------------------------
assert.strictEqual(
  segcache.sha256Hex(Buffer.from('abc')),
  crypto.createHash('sha256').update('abc').digest('hex'),
  'sha256Hex must agree with crypto'
);
assert.ok(/^[0-9a-f]{64}$/.test(segcache.sha256Hex(Buffer.alloc(0))), 'empty-input digest shape');

// --- range parsing: the cushion keeps whatever this declines ------------------
assert.deepStrictEqual(segcache.parseRangeHeader('bytes=0-'), { begin: 0, end: null, ranged: true });
assert.deepStrictEqual(segcache.parseRangeHeader('bytes=5-10'), { begin: 5, end: 10, ranged: true });
assert.deepStrictEqual(segcache.parseRangeHeader('bytes=-500'), { suffix: 500, ranged: true });
assert.deepStrictEqual(segcache.parseRangeHeader('bytes=0-100,200-300'), { multiple: true });
assert.strictEqual(segcache.parseRangeHeader(''), null);
assert.strictEqual(segcache.parseRangeHeader('words=0-'), null);
assert.strictEqual(segcache.parseRangeHeader('bytes=-'), null);

// --- sessions over a tiny disk cap --------------------------------------------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'segcache-unit-'));
const lines = [];
const inst = segcache.createSegCache({
  dir,
  chunkMb: 1,
  maxMb: 0.003, // ~3 KiB: two 1 KiB chunks per session already overrun it
  log: (tag, ...rest) => lines.push([tag, ...rest].join(' ')),
});

function mkSession(token) {
  return inst.open({
    token,
    primary: { url: 'http://127.0.0.1:1/unreachable', label: token },
    alts: [],
  });
}

const a = mkSession('unit-a');
const b = mkSession('unit-b');
const aKey = a.candidates[0].key;

// unit-b carries one small chunk: with no write at all it would never get a directory, and the
// survival check below would pass for the wrong reason.
inst.__test.writeChunk(b, 0, Buffer.alloc(512, 9), b.candidates[0].key);

// Direct writes exercise the same checksum-and-rename path the fetcher uses.
inst.__test.writeChunk(a, 0, Buffer.alloc(1024, 1), aKey);
inst.__test.writeChunk(a, 1, Buffer.alloc(1024, 2), aKey);
assert.ok(inst.__test.verifyChunk(a, 0) && inst.__test.verifyChunk(a, 1), 'written chunks must verify');

// Tamper with one byte inside the .ok file: verification reads the disk, so it must catch it.
const p0 = path.join(dir, 'unit-a', '0.ok');
const raw = fs.readFileSync(p0);
raw[0] ^= 0xff;
fs.writeFileSync(p0, raw);
assert.strictEqual(inst.__test.verifyChunk(a, 0), false, 'a tampered chunk must fail its checksum');
fs.writeFileSync(p0, Buffer.alloc(1024, 1));
assert.ok(inst.__test.verifyChunk(a, 0), 'a restored chunk must verify again');

// The manifest carries the checksums a resumed session will trust.
inst.__test.flushManifest(a);
const man = JSON.parse(fs.readFileSync(path.join(dir, 'unit-a', 'manifest.json'), 'utf8'));
assert.strictEqual(man.chunks['0'].sha, segcache.sha256Hex(Buffer.alloc(1024, 1)), 'manifest checksum 0');
assert.strictEqual(man.chunks['1'].sha, segcache.sha256Hex(Buffer.alloc(1024, 2)), 'manifest checksum 1');

// --- LRU eviction under an overrun ---------------------------------------------
const c = mkSession('unit-c');
inst.__test.writeChunk(c, 0, Buffer.alloc(1024, 3), c.candidates[0].key);
inst.__test.writeChunk(c, 1, Buffer.alloc(1024, 3), c.candidates[0].key);
// Make unit-a the least recently used finished session; unit-b is merely old.
a.lastUsed = Date.now() - 10000;
b.lastUsed = Date.now() - 5000;
inst.__test.evictNow();
assert.ok(!fs.existsSync(path.join(dir, 'unit-a')), 'the least recently used session must be evicted first');
assert.ok(fs.existsSync(path.join(dir, 'unit-b')), 'an older-but-newer session survives');
assert.ok(fs.existsSync(path.join(dir, 'unit-c')), 'the newest session survives');

inst.shutdown();
fs.rmSync(dir, { recursive: true, force: true });
console.log('SEGCACHE UNIT OK');