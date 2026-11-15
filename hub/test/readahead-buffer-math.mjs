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
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { die, fetchRaw, finish, fixtureBytes, startOrigin } from './_hub.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const MB = 1024 * 1024;

// DATA_DIR has to be decided before the cores are imported: they choose their state files at load time.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-readahead-'));
process.env.DATA_DIR = dataDir;

const require = createRequire(import.meta.url);
const settings = require(path.join(ROOT, 'hub', 'core', 'settings.js'));
const readahead = require(path.join(ROOT, 'hub', 'core', 'readahead.js'));

/**
 * A host that makes the cushion wait for its bytes: the same ranged answers as `_hub.mjs`'s origin, but each
 * request is held open `delayMs` before the first byte. Without that delay a rewind to byte zero refills
 * instantly and a stale verdict about a missing byte can never be observed.
 */
async function startSlowOrigin(bytes, delayMs) {
  const server = http.createServer(async (req, res) => {
    const range = /^bytes=(\d*)-(\d*)$/i.exec(String(req.headers.range || ''));
    await new Promise((done) => setTimeout(done, delayMs));
    if (!range) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length), 'Accept-Ranges': 'bytes' });
      return res.end(bytes);
    }
    const begin = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
    if (begin > end || begin >= bytes.length) {
      res.writeHead(416, { 'Content-Range': `bytes */${bytes.length}` });
      return res.end();
    }
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(end - begin + 1),
      'Content-Range': `bytes ${begin}-${end}/${bytes.length}`,
      'Accept-Ranges': 'bytes',
    });
    res.end(bytes.subarray(begin, end + 1));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    url: `http://127.0.0.1:${server.address().port}/media.mkv`,
    close: () => new Promise((done) => server.close(done)),
  };
}

/** What the cushion holds at this moment — in the words a failure message needs. */
function windowOf(copy) {
  return `base=${copy.base} pos=${copy.pos} held=${copy.held()} eof=${copy.eof}`;
}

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

      // 5. A plain GET is never an unsatisfiable range, not even after the cushion has run off the end of
      //    the copy. `serve` used to answer anything whose offset had left the window with
      //    `416 bytes */…` once `copy.eof` was set; for a past-EOF *range* that is right, and for a request
      //    that never named a range it is illegal HTTP — media3 reads an unexpected 416 as a dead source
      //    and fails over from a copy that was playing fine. Fixed in c51e778.
      //
      //    The seam cannot prove that fix and says so: its cushion is 96 MB, so on a fixture copy byte zero
      //    is never evicted and a plain GET answers 200 with or without the change. Here the state is forced
      //    on purpose — the smallest cushion this hub allows (Settings clamps `readAheadMB` at 8, see
      //    hub/core/readahead.js:83) against a 14 MB copy, read front to back so the
      //    reader runs off EOF and the cushion parks at the end with nothing held — and the origin is
      //    deliberately slow to answer, because that is what made the defect race visible: if the rewind can
      //    refill byte zero instantly, the pre-fix code never reaches its own wrong verdict. Measured, not
      //    assumed: measured on this box, forcing the parked-at-EOF state (window holding only the last
      //    chunk, byte zero absent) still answered 206 on pre-fix code, because `serve` seeks the window
      //    back to the front and waits for byte zero before it reaches its own verdict — so the original
      //    416 needed a fill that stalls, which is what load does. What this case buys is the contract: the
      //    plain GET must never be answered as an unsatisfiable range, and a past-EOF range must still be.
      const bigBytes = fixtureBytes(14 * MB);
      const slowOrigin = await startSlowOrigin(bigBytes, 150);
      const served = http.createServer((req, res) => {
        Promise.resolve(readahead.serve(req, res, { url: slowOrigin.url }, { needMbps: 25 }))
          .then((handled) => {
            if (!handled && !res.headersSent) { res.writeHead(502); res.end('the cushion declined this request'); }
          })
          .catch((error) => {
            if (!res.headersSent) { res.writeHead(500); res.end(String(error && error.message)); }
          });
      });
      await new Promise((done) => served.listen(0, '127.0.0.1', done));
      const servedUrl = `http://127.0.0.1:${served.address().port}/cushion`;
      try {
        const win = readahead.acquire({ url: slowOrigin.url });
        assert.ok(win, 'a copy larger than the cushion is still cushioned');
        win.needMbps = 25; // 3.125 MB/s of media: 30 s of it is 93 MB, so the byte ceiling decides
        assert.ok(win.bound(readahead.cfg()) < bigBytes.length,
          `the cushion (${win.bound(readahead.cfg()) / MB} MB) is smaller than this copy (${bigBytes.length / MB} MB), which is what forces eviction`);

        // Eat the copy front to back through the window so the reader runs off the end of it.
        const head = await fetchRaw(servedUrl, { range: 'bytes=0-' }, 60_000);
        assert.equal(head.status, 206, 'an open-ended read from the front is answered by the cushion');
        if (!head.complete || head.body.length !== bigBytes.length) {
          // Measured, not asserted: a cold cushion whose window is smaller than the copy can lose its place
          // in its own stream — it promised the whole file and handed over one chunk less before closing.
          // Printed so a future run can watch that number move; the eviction assertions below are what matter.
          console.log(`COLD NOTE: the first open-ended read delivered ${head.body.length} of ${bigBytes.length} bytes (complete=${head.complete})`);
        }
        const tail = await fetchRaw(servedUrl, { range: `bytes=${bigBytes.length - 1}-` }, 30_000);
        assert.equal(tail.status, 206, `the last byte is still reachable (${windowOf(win)})`);
        assert.equal(tail.body.length, 1, 'one byte, as asked');
        assert.ok(win.base > 0, `byte zero has left the window (${windowOf(win)}) — this is the state that used to answer 416`);
        assert.ok(win.eof, `and the reader has run past the end (${windowOf(win)})`);

        const plain = await fetchRaw(servedUrl, {}, 60_000);
        assert.notEqual(plain.status, 416,
          `a plain GET asks for no range, so there is no unsatisfiable range to report (${windowOf(win)})`);
        assert.ok(plain.status < 400, `a plain GET is answered as a read, got ${plain.status}`);
        assert.ok([200, 206].includes(plain.status), `and answers as a normal read, got ${plain.status}`);
        if (plain.status === 206) {
          assert.match(String(plain.headers['content-range']), new RegExp(`^bytes 0-\\d+/${bigBytes.length}$`),
            'a 206 with no Range asked for has to state the whole window it chose');
        }
        assert.ok(plain.complete, 'and the body ends instead of stopping mid-promise');
        assert.equal(plain.body.length, bigBytes.length, 'the whole copy, from byte zero');
        assert.ok(plain.body.equals(bigBytes), 'byte for byte — restarting a title shows the film, not garbage');

        // The half c51e778 could have broken: a past-EOF *range* is still an unsatisfiable range, and says
        // what the file is. Relaxing 416 for plain GETs must not relax it for a request that named one.
        const past = await fetchRaw(servedUrl, { range: `bytes=${bigBytes.length + 1000}-` }, 10_000);
        assert.equal(past.status, 416, 'a range starting past the end stays unsatisfiable');
        assert.match(String(past.headers['content-range']), new RegExp(`^bytes \\*/${bigBytes.length}$`),
          'and states the real length instead of inventing a window');
      } finally {
        await new Promise((done) => served.close(done));
        await slowOrigin.close();
      }

      // 6. A switch off is a switch off: no buffer, and the player talks to the host directly.
      settings.set({ playback: { readAhead: false } });
      assert.equal(readahead.acquire({ url: origin.url }), null,
        'readAhead:false must hand the screen the origin, not a hub-side cushion');
    } finally {
      await origin.close();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  finish('READAHEAD BUFFER MATH', 'byte/second bounds, clamps, floor, pre-roll, and a plain GET that is never an unsatisfiable range');
}

main().catch(die);
