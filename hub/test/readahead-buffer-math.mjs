#!/usr/bin/env node
/*
 * hub/test/readahead-buffer-math.mjs — the cushion in front of the player has to stay a cushion.
 *
 * core/readahead.js holds a rolling window of one copy in RAM so a screen never waits on the swarm. Its
 * whole safety argument is arithmetic: at most `readAheadMB` bytes AND at most `readAheadSec` seconds of
 * that copy's own bitrate, whichever is smaller, floored at 2 MB, and re-read from Settings on every use.
 * Get that wrong and either the hub OOMs a Raspberry Pi or a 25 Mbps copy eats 300 MB of RAM for a film
 * nobody is watching any more. Nothing tested the arithmetic headlessly.
 *
 * This drives the real module against a fake origin that answers ranged GETs — no TorrServer, no network —
 * and checks the numbers the comments promise.
 *
 *   node hub/test/readahead-buffer-math.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { die, finish, fixtureBytes, startOrigin } from './_hub.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const MB = 1024 * 1024;

// DATA_DIR has to be decided before the cores are imported: they choose their state files at load time.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-readahead-'));
process.env.DATA_DIR = dataDir;

const require = createRequire(import.meta.url);
const settings = require(path.join(ROOT, 'hub', 'core', 'settings.js'));
const readahead = require(path.join(ROOT, 'hub', 'core', 'readahead.js'));

async function main() {
  try {
    // 1. A household's Settings values reach the reader, still in the units the code claims.
    settings.set({ playback: {
      readAhead: true,
      readAheadMB: 8,
      readAheadSec: 30,
      readAheadConns: 2,
      readAheadChunkMB: 1,
      readAheadCopies: 2,
      preBufferMB: 1,
      preBufferSec: 5,
      preBufferMs: 4000,
    } });
    let c = readahead.cfg();
    assert.equal(c.on, true, 'read-ahead is on unless the household switches it off');
    assert.equal(c.maxBytes, 8 * MB, 'the byte ceiling comes from Settings, in megabytes');
    assert.equal(c.maxSec, 30, 'and so does the seconds ceiling');
    assert.equal(c.copies, 2, 'the number of copies cushioned at once is a setting too');

    // 2. Absurd input is clamped, not honoured: a screen asking for 999999 MB must not be believed.
    settings.set({ playback: { readAheadMB: 999999, readAheadSec: 999999 } });
    c = readahead.cfg();
    assert.ok(c.maxBytes <= 2048 * MB && c.maxBytes > 8 * MB,
      `an insane readAheadMB is clamped to a sane ceiling (got ${c.maxBytes / MB} MB)`);
    assert.ok(c.maxSec <= 900 && c.maxSec > 30, `an insane readAheadSec is clamped (got ${c.maxSec}s)`);
    settings.set({ playback: { readAheadMB: 8, readAheadSec: 30 } });

    // 3. Whichever bound is smaller wins, and the floor keeps a tiny window useless-but-safe.
    const originBytes = fixtureBytes(6 * MB);
    const origin = await startOrigin(originBytes);
    try {
      const copy = readahead.acquire({ url: origin.url });
      assert.ok(copy, 'a direct internet copy is cushioned while bufferDirect is on');

      copy.needMbps = 25; // 3.125 MB/s: 30 s of it is 93 MB, so the byte ceiling decides
      assert.equal(copy.bound(readahead.cfg()), 8 * MB,
        'a fast copy is capped by readAheadMB, not by seconds — this is what stops 300 MB of RAM for one film');

      copy.needMbps = 1; // 125 KB/s: 30 s of it is 3.75 MB, so the seconds ceiling decides
      assert.equal(copy.bound(readahead.cfg()), Math.round(30 * (1e6 / 8)),
        'a slow copy is capped by seconds of media, which is the honest unit');

      copy.needMbps = 0.4; // 15 s of media is under the floor, and a sub-2 MB cushion buffers nothing
      assert.equal(copy.bound(readahead.cfg()), 2 * MB, 'the window never shrinks below two megabytes');

      // 4. Filling it stays inside that ceiling, and the pre-roll target is the smaller of its three bounds.
      const needBpsFor = (mbps) => (mbps * 1e6) / 8;
      copy.needMbps = 1;
      readahead.prime({ url: origin.url }, { bytes: 40 * MB, needMbps: 1 });
      const pre = await readahead.preBuffer(copy, { sec: 5, bytes: 1 * MB, budgetMs: 4000 });
      assert.ok(pre.bytes > 0, 'the pre-roll actually pulled bytes from the origin');
      assert.ok(pre.bytes <= copy.bound(readahead.cfg()) + readahead.cfg().chunkBytes,
        `the cushion never exceeds its bound (+ one chunk of slack): ${pre.bytes} bytes held`);
      const target = Math.min(1 * MB, 5 * needBpsFor(1));
      assert.ok(pre.bytes >= target || copy.eof,
        `the pre-roll reaches min(preBufferMB, preBufferSec x bitrate) = ${target}, got ${pre.bytes}`);
      assert.ok(Number.isFinite(pre.ms) && pre.ms < 4000 + 500, 'and it never runs past its own budget');

      // 5. A switch off is a switch off: no buffer, and the player talks to the host directly.
      settings.set({ playback: { readAhead: false } });
      assert.equal(readahead.acquire({ url: origin.url }), null,
        'readAhead:false must hand the screen the origin, not a hub-side cushion');
    } finally {
      await origin.close();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  finish('READAHEAD BUFFER MATH', 'byte/second bounds, clamps, floor and pre-roll all as documented');
}

main().catch(die);
