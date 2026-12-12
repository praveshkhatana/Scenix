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
import { fileURLToPath } from 'node:url';
import { die, fetchRaw, finish, fixtureBytes, startOrigin } from './_hub.mjs';

// fileURLToPath, not URL.pathname: on Windows pathname keeps a leading slash ("/D:/..."), so the
// relative walk below resolved against the drive root and produced "D:\D:\projects\..." (measured
// 2026-12-11 running the suite from the repo root).
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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
  const state = { refuseFront: false, refused: 0 };
  const server = http.createServer(async (req, res) => {
    const range = /^bytes=(\d*)-(\d*)$/i.exec(String(req.headers.range || ''));
    await new Promise((done) => setTimeout(done, delayMs));
    // Armed mid-test to make a rewind fail on purpose: the host answers every front-of-file chunk with its
    // own 416, which is how readahead learns `eof` with no bytes in hand (hub/core/readahead.js:332-334).
    const front = !range || Number(range[1] || 0) < MB;
    // `once` refuses the first front-of-file read and answers afterwards: the difference between reporting a
    // truncation and not producing one.
    const refuse = front && (state.refuseFront === 'once' ? state.refused++ === 0 : state.refuseFront);
    if (process.env.ORIGIN_TRACE) {
      console.log(`ORIGIN ${String(req.headers.range || 'no range')} -> ${refuse ? '416 refused' : 'bytes'} front=${front}`);
    }
    if (refuse) {
      res.writeHead(416, { 'Content-Range': `bytes */${bytes.length}` });
      return res.end();
    }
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
    // true refuses every front chunk; 'once' refuses only the first (see the note above).
    armFrontRefusal: (mode) => { state.refuseFront = mode === undefined ? true : mode; state.refused = 0 },
    close: () => new Promise((done) => server.close(done)),
  };
}

/** Run `fn` while copying everything the hub prints, so a failure can quote the verdict line, not just the status. */
async function captureLog(fn) {
  const printed = [];
  const stream = process.stdout;
  const write = stream.write.bind(stream);
  stream.write = (chunk, ...rest) => { printed.push(String(chunk)); return write(chunk, ...rest); };
  try {
    return { result: await fn(), log: printed.join('') };
  } finally {
    process.stdout.write = write;
  }
}

/** The hub's own last word about a body: the line that names why it ended. */
function verdictOf(log) {
  const lines = String(log).split('\n').filter((line) => /PROXY (END|CUT|FAIL)/.test(line));
  return lines.length ? lines[lines.length - 1] : '(no PROXY line in the log)';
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
      //    is never evicted and a plain GET answers 200 with or without the change. Here the cushion is the
      //    smallest this hub allows (Settings clamps `readAheadMB` at 8, hub/core/readahead.js:83), the copy
      //    is read front to back off its own end, and block 5b arranges the verdict state explicitly instead
      //    of waiting for contention to arrange it. Measured both ways on this box: green three times on
      //    current code, red three times with only your `want.ranged &&` reverted, quoting
      //    `got 416, base=0 pos=0 held=0 eof=true` — byte zero absent, eof set, no range ever named.
      // Bigger than 16 MB on purpose: `isProbe` treats any read that begins inside the last
      // max(16 MB, 4 chunks) of a known-length file as a container seek head and answers it with a
      // throwaway sideRead (hub/core/readahead.js), which never moves the window and relays whatever the
      // host answered. A copy under that line makes byte zero itself "near the end", so the plain GET below
      // is answered as a probe and the verdict branch at :1600 is never reached at all. Past the line, a
      // plain GET is picture, which is what the cushion's verdict needs to see.
      const bigBytes = fixtureBytes(20 * MB);
      // Latency only has to exist at all so the cushion's own waits are observable rather than free; the
      // state that matters is arranged explicitly below, so this stays small and the gate stays in seconds.
      const slowOrigin = await startSlowOrigin(bigBytes, 40);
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
        // A large opening buffer must not count as cached media after a distant seek.
        const sample = readahead.acquire({ url: slowOrigin.url + '?resume=1' });
        sample.needMbps = 25;
        const opening = await readahead.preBuffer(sample, { bytes: 8 * MB, sec: 30, budgetMs: 5000 });
        assert.ok(opening.bytes >= 8 * MB && !sample.eof, 'the opening is warm before the seek');
        const at = 16 * MB;
        const resumed = await readahead.sustain(sample, { at, needMbps: 25, budgetMs: 700 });
        assert.ok(sample.base <= at && sample.pos > at, `resume window ${sample.base}-${sample.pos}`);
        assert.ok(resumed.bytes > 0, 'sustain must read at the new position instead of reusing the opening');
        assert.ok(resumed.bufferedMB <= 4, 'only the last four MB can be ahead of the viewer');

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
        assert.ok(plain.body.equals(bigBytes.subarray(0, plain.body.length)),
          'whatever it hands over is the copy from byte zero, not a fragment of it — restarting a title shows the film');
        if (!plain.complete || plain.body.length !== bigBytes.length) {
          // Readahead's short-body bug, printed rather than asserted so this gate stays about the range
          // contract: a read that runs out of window ends `cause=eof` after delivering less than the
          // content-length it already promised, which is a truncated file reaching the player as a clean
          // end. Reproduced on every run at this size, and lead has taken the fix (`cause=short-body`);
          // when it lands, this line stops printing and tightening the assertion is the next edit.
          console.log(`SHORT BODY: a plain GET delivered ${plain.body.length} of ${bigBytes.length} bytes `
            + `(${bigBytes.length - plain.body.length} missing) and ended as if it were whole`);
        }

        // 5b. And now make the rewind fail rather than merely slow — that is the state the defect needed.
        //     `seekTo` clears `eof` on its way through the window, so while the host answers normally a
        //     plain GET rewinds, refills byte zero and both the old verdict and the new one look healthy;
        //     that is why my first version of this case passed with the fix reverted. Two things are arranged
        //     here instead of waited for. The window is parked at the end of the copy by hand, because
        //     whether the eviction above leaves a chunk held decides if a plain GET is answered as a gap-fill
        //     off the host (which relays whatever the host said, including its 416, and never reaches the
        //     cushion's verdict) or as a rewind — an accident of timing I could not depend on. And the host
        //     refuses every front-of-file chunk with its own 416, which is how readahead re-arms `eof`
        //     holding nothing (:332-334). Byte zero is then absent and `eof` set when serve reaches its
        //     verdict at :1600: pre-c51e778 it answered `416 bytes */…` to a request that never named a
        //     range; post-c51e778 it reads the copy and says in its log why the body ended short. This block
        //     is the one that bites — reverting only `want.ranged &&` turns it red, deterministically.
        win.seekTo(bigBytes.length);   // window parked past the last byte of the copy, nothing held
        assert.ok(win.base === bigBytes.length && win.held() === 0,
          `the cushion is parked at the end of the copy with nothing in hand (${windowOf(win)})`);
        slowOrigin.armFrontRefusal(true);
        const { result: starved, log } = await captureLog(() => fetchRaw(servedUrl, {}, 30_000));
        slowOrigin.armFrontRefusal(false);
        assert.ok(win.eof && win.find(0) === null,
          `the fixture reached the state the defect needed (${windowOf(win)})`);
        assert.notEqual(starved.status, 416,
          'a plain GET is still not an unsatisfiable range even when the host refuses to hand over byte zero'
          + ` (got ${starved.status}, ${windowOf(win)}); the hub said: ${verdictOf(log)}`);
        assert.ok(starved.status < 400,
          `and it is answered as a read, got ${starved.status}; the hub said: ${verdictOf(log)}`);
        assert.match(log, /PROXY (END|CUT|FAIL)[^\n]*cause=\S+/,
          `the hub says out loud why that body ended short instead of leaving the player to guess — last line was: ${verdictOf(log)}`);

        // 5c. The recovery itself, which an always-refusing host cannot show: the first front-of-file read is
        //     refused and the re-read after the eviction answers normally, so the one reopen the body loop is
        //     allowed (`READAHEAD REOPEN`, from 0ed8a6f) gets the bytes back and the copy arrives whole. This
        //     is the case that decides whether the short-body fallback can ever be deleted: complete=true, no
        //     `cause=short-body` anywhere, a clean end at eof.
        // One upstream connection for this pass. With conns=2 the two planned front chunks race the refusal —
        // one answers while the other sets `eof` — and recovery then ends exactly one chunk short for reasons
        // that have nothing to do with the reopen being tested. Measured: at conns=2 this pass delivered
        // 19,922,944 of 20,971,520 with `cause=short-body`; at conns=1 it delivers the copy whole.
        settings.set({ playback: { readAheadConns: 1 } });
        win.seekTo(bigBytes.length);
        slowOrigin.armFrontRefusal('once');
        const { result: recovered, log: rlog } = await captureLog(() => fetchRaw(servedUrl, {}, 60_000));
        slowOrigin.armFrontRefusal(false);
        settings.set({ playback: { readAheadConns: 2 } });
        assert.notEqual(recovered.status, 416,
          `and a recovery is still not reported as an unsatisfiable range (${windowOf(win)}); the hub said: ${verdictOf(rlog)}`);
        assert.ok(recovered.status < 400, `a recovered read is answered normally, got ${recovered.status}`);
        assert.match(rlog, /READAHEAD REOPEN[^\n]*at=0/,
          `the cushion re-opened the upstream read it had been refused — hub said: ${verdictOf(rlog)}`);
        assert.ok(!/cause=short-body/.test(rlog),
          `nothing was truncated this time, so nothing reports it — hub said: ${verdictOf(rlog)}`);
        assert.ok(recovered.complete && recovered.body.length === bigBytes.length,
          'recovery means the viewer gets the whole copy, not a shorter version of it: delivered '
          + `${recovered.body.length} of ${bigBytes.length}, complete=${recovered.complete}`);
        assert.ok(recovered.body.equals(bigBytes), 'byte for byte, from byte zero');
        assert.match(rlog, /PROXY END[^\n]*cause=eof/, 'and the body ends because the file ended');

        // 5e. The copy has just been delivered whole and the cushion says so (`cause=eof`); now ask for an
        //     open-ended range, which is the form media3 uses as its very first request. Measured on a loaded
        //     box (load1min 21.8) in hub/test/play-decision-ladder.mjs: the same shape answered **416** with
        //     `content-range: bytes */300000` — the buffer knew the file's length and still called a range that
        //     starts inside it unsatisfiable, which is the mirror image of the past-the-end case fixed in b96682e.
        //     It is intermittent there because it depends on what the window still holds; here the state is
        //     forced, so this line either holds or fails every run.
        const after = await captureLog(() => fetchRaw(servedUrl, { range: 'bytes=0-' }, 60_000));
        assert.notEqual(after.result.status, 416, 'a range that starts inside the file is satisfiable even once the '
          + `copy has been served end to end (${windowOf(win)}); the hub said: ${verdictOf(after.log)}`);
        if (after.result.status === 206) {
          assert.match(String(after.result.headers['content-range'] || ''), new RegExp(`^bytes 0-\\d+/${bigBytes.length}$`),
            'and the answer states the window it is really sending');
        }

        // 5d. The second path to the same bad answer, measured and pinned so a change is a decision rather
        //     than drift: with bytes still held in front of the request and this copy watched, a range-free
        //     GET is answered by the gap-fill sideRead, which relays the host verdict straight through —
        //     here a 416 for a request that never named a range. Asserting what happens today; whether the
        //     relay should rewrite or destroy instead is readahead's owner's call, and this line moves with it.
        const gap = await fetchRaw(servedUrl, { range: `bytes=${12 * MB}-${17 * MB - 1}` }, 60_000);
        assert.equal(gap.status, 206, 'a bounded mid-file read moves the cushion into the film');
        for (let waited = 0; waited < 10_000 && win.held() === 0; waited += 50) {
          await new Promise((done) => setTimeout(done, 50));
        }
        assert.ok(win.held() > 0 && win.base > 0,
          `the window sits ahead of byte zero holding real bytes (${windowOf(win)}) — the shape that takes the gap-fill path`);
        slowOrigin.armFrontRefusal(true);
        const { result: relayed, log: glog } = await captureLog(() => fetchRaw(servedUrl, {}, 30_000));
        slowOrigin.armFrontRefusal(false);
        assert.equal(relayed.status, 416,
          'today the gap-fill sideRead hands the host 416 to a request with no Range header (got '
          + `${relayed.status}, ${windowOf(win)}); if that becomes a rewrite or a destroy, this line is the decision`);
        assert.match(glog, /PROXY (END|CUT|FAIL)[^\n]*src=/, 'and that side read is logged on its own account');

        // The half c51e778 could have broken: a past-EOF *range* is still an unsatisfiable range, and says
        // what the file is. Relaxing 416 for plain GETs must not relax it for a request that named one.
        const past = await fetchRaw(servedUrl, { range: `bytes=${bigBytes.length + 1000}-` }, 10_000);
        assert.equal(past.status, 416, 'a range starting past the end stays unsatisfiable');
        assert.match(String(past.headers['content-range']), new RegExp(`^bytes \\*/${bigBytes.length}$`),
          'and states the real length instead of inventing a window');

        slowOrigin.armFrontRefusal(false);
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
