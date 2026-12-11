#!/usr/bin/env node
'use strict';
/*
 * hub/test/segstore-recall.test.mjs - the TIER-F recall pool and its segcache integration.
 *
 * Pure node, no network, no timers to fight: every assertion is deterministic.
 *   - the store itself: put/lookup/read, byte-cap LRU eviction, pinned entries survive eviction,
 *     and a second instance over the same directory recalls the pool across a "restart";
 *   - the integration: with recall ON, chunks completed by one session are mirrored into the pool,
 *     a later session over the same content seeds from it (swarm-independent: no server exists),
 *     and with the knob UNSET the store directory is never created - today's behaviour, unchanged.
 *
 * Run: node hub/test/segstore-recall.test.mjs
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSegStore } from '../core/segstore.js';
import { createSegCache } from '../core/segcache.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'segstore-recall-'));
const logsOf = (sink) => (...rest) => sink.push(rest.map(String).join(' '));

// ---------------------------------------------------------------- store unit behaviour

{
  const dir = path.join(tmpRoot, 'store-unit');
  const logs = [];
  const store = createSegStore({ dir, maxBytes: Math.floor(2.5 * 1024 * 1024), log: logsOf(logs) });

  const a = Buffer.alloc(1024 * 1024, 0x41); // 1 MiB of 'A'
  const b = Buffer.alloc(1024 * 1024, 0x42); // 1 MiB of 'B'
  assert.strictEqual(store.putChunk('h:aa:1', 0, a, { fileSize: 2 * 1024 * 1024, chunkBytes: 1024 * 1024 }), true);
  assert.strictEqual(store.putChunk('h:bb:2', 0, b, { fileSize: 1024 * 1024, chunkBytes: 1024 * 1024 }), true);

  const hit = store.lookup('h:aa:1');
  assert.ok(hit && hit.fileSize === 2 * 1024 * 1024, 'lookup carries the file size');
  assert.deepStrictEqual([...hit.chunks.keys()], [0], 'the written chunk index is visible');
  const got = store.readChunk('h:aa:1', 0);
  assert.ok(got && got.equals(a), 'readChunk returns the whole bytes');
  assert.strictEqual(store.readChunk('h:aa:1', 5), null, 'an unwritten index is a miss');
  assert.strictEqual(store.lookup('h:none'), null, 'an unknown key is a miss');

  // Cap pressure: a third entry pushes the pool past its cap; the least-recently-accused unpinned
  // entry is evicted first. Pin 'h:aa:1' so it survives; 'h:bb:2' is the victim.
  store.pin('h:aa:1');
  const c = Buffer.alloc(1024 * 1024, 0x43);
  store.putChunk('h:cc:3', 0, c, { fileSize: 1024 * 1024, chunkBytes: 1024 * 1024 });
  assert.strictEqual(store.lookup('h:bb:2'), null, 'LRU evicted the unpinned oldest entry');
  assert.ok(store.lookup('h:aa:1'), 'the pinned entry survived eviction');
  assert.ok(store.stats().bytes <= store.stats().maxBytes, 'the cap is respected after eviction');
  store.unpin('h:aa:1');

  // Restart: a fresh instance over the same directory counts the survivors from the filesystem.
  const again = createSegStore({ dir, maxBytes: Math.floor(2.5 * 1024 * 1024), log: logsOf([]) });
  assert.ok(again.lookup('h:aa:1'), 'a restarted store recalls its pool');
  assert.ok(again.readChunk('h:aa:1', 0).equals(a), 'recalled chunks still verify by length');
  assert.ok(again.stats().bytes > 0, 'the census recounted real bytes');
}

// ---------------------------------------------------------------- segcache integration

const CHUNK = 256 * 1024;
const FILE_SIZE = 2 * CHUNK;

function makeBuffers() {
  return [Buffer.alloc(CHUNK, 0x61), Buffer.alloc(CHUNK, 0x62)];
}

{
  // Recall ON: two sessions, one content key, no server anywhere.
  const dir = path.join(tmpRoot, 'sess-on');
  const logs = [];
  const inst = createSegCache({ dir, chunkMb: 0.25, recall: true, log: logsOf(logs) });
  const bufs = makeBuffers();

  const s1 = inst.open({ token: 'press-one', fileSize: FILE_SIZE, primary: { url: 'http://127.0.0.1:9/movie.mp4', label: 'copy' } });
  assert.ok(/^u:[0-9a-f]{32}$/.test(s1.contentKey || ''), 'http seats get a hashed URL-spine key');
  assert.strictEqual(inst.__test.writeChunk(s1, 0, bufs[0], s1.candidates[0].key), true);
  assert.strictEqual(inst.__test.writeChunk(s1, 1, bufs[1], s1.candidates[0].key), true);
  assert.ok(fs.existsSync(path.join(dir, 'store')), 'the pool directory exists with recall on');
  inst.release(s1, 'finished');

  const s2 = inst.open({ token: 'press-two', fileSize: FILE_SIZE, primary: { url: 'http://127.0.0.1:9/movie.mp4', label: 'copy' } });
  assert.strictEqual(s2.stats ? s2.stats.recalledChunks : 0, 2, 'the second press seeded both chunks');
  const pulled = await inst.pull('press-two', 0, 100);
  assert.ok(pulled.buf && pulled.buf.length === 100, 'the second press serves bytes with no swarm');
  assert.ok(pulled.buf.equals(bufs[0].subarray(0, 100)), 'recalled bytes are the same bytes');
  const st = inst.stats('press-two')[0];
  assert.strictEqual(st.recalledChunks, 2, 'stats report the recall honestly');
  assert.strictEqual(st.ended, true, 'a fully pooled file is complete on arrival');
  inst.shutdown();

  // The default: knob unset means no pool directory and no behavioural difference.
  const dir2 = path.join(tmpRoot, 'sess-off');
  const logs2 = [];
  const inst2 = createSegCache({ dir: dir2, chunkMb: 0.25, log: logsOf(logs2) });
  const s3 = inst2.open({ token: 'plain', primary: { url: 'http://127.0.0.1:9/movie.mp4', label: 'copy' } });
  assert.strictEqual(s3.contentKey, undefined, 'without the knob there is no content key work');
  assert.ok(!fs.existsSync(path.join(dir2, 'store')), 'with the knob unset no pool is created');
  assert.ok(!logs2.some((l) => l.includes('SEGS STORE')), 'no store logs with the knob unset');
  inst2.release(s3, 'finished');
  inst2.shutdown();
}

console.log('SEGSTORE RECALL TEST OK');